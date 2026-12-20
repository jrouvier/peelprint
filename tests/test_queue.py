"""The shared print queue: /api/queue and printing with queue_id."""

from __future__ import annotations

import copy
import json

import pytest

from peelprint import store as store_module
from peelprint.store import Store
from tests.test_api import print_body
from tests.test_store import TEMPLATE


def item(**overrides) -> dict:
    body = {"template": copy.deepcopy(TEMPLATE), "vars": {"item": "Rice"}, "copies": 2}
    body.update(overrides)
    return body


def test_queue_starts_empty(client):
    reply = client.get("/api/queue")
    assert reply.status == 200
    assert reply.json == {"items": [], "count": 0, "max_items": 500}
    assert reply.headers["etag"]


def test_add_list_remove_and_clear(client):
    reply = client.post(
        "/api/queue",
        {"items": [item(source="ui", slug="pantry-jar", name="Rice jar"), item(n=7)]},
    )
    assert reply.status == 201, reply.body
    created = reply.json["items"]
    assert reply.json["count"] == 2
    first, second = created
    assert len(first["id"]) == 32 and first["added"]
    assert first["source"] == "ui" and first["slug"] == "pantry-jar"
    assert first["name"] == "Rice jar" and first["copies"] == 2 and first["n"] == 1
    assert first["template"] == TEMPLATE and first["vars"] == {"item": "Rice"}
    # Defaults: the template's name, source "api", no slug.
    assert second["name"] == TEMPLATE["name"] and second["source"] == "api"
    assert second["slug"] is None and second["n"] == 7

    listed = client.get("/api/queue")
    assert [i["id"] for i in listed.json["items"]] == [first["id"], second["id"]]
    # Polling with the ETag is cheap while nothing changes.
    etag = listed.headers["etag"]
    assert client.get("/api/queue", headers={"If-None-Match": etag}).status == 304

    assert client.delete(f"/api/queue/{first['id']}").json == {"ok": True, "id": first["id"]}
    again = client.get("/api/queue", headers={"If-None-Match": etag})
    assert again.status == 200 and again.json["count"] == 1
    missing = client.delete(f"/api/queue/{first['id']}")
    assert missing.status == 404 and missing.json["code"] == "queue_item_not_found"
    assert client.delete("/api/queue/../../etc").status == 404

    assert client.delete("/api/queue").json == {"ok": True, "removed": 1}
    assert client.get("/api/queue").json["count"] == 0


def test_replace_keeps_the_place_with_a_new_id(client):
    created = client.post("/api/queue", {"items": [item(), item(), item()]}).json["items"]
    old = created[1]
    edited = {**TEMPLATE, "name": "Edited"}
    reply = client.put(
        f"/api/queue/{old['id']}",
        {"item": item(template=edited, vars={"item": "Beans"}, copies=3, source="ui")},
    )
    assert reply.status == 200, reply.body
    new = reply.json["item"]
    assert reply.json["replaced"] == old["id"] and reply.json["count"] == 3
    assert new["id"] != old["id"] and new["added"] == old["added"]
    assert new["name"] == "Edited" and new["vars"] == {"item": "Beans"} and new["copies"] == 3
    listed = client.get("/api/queue").json["items"]
    assert [i["id"] for i in listed] == [created[0]["id"], new["id"], created[2]["id"]]

    # The old id is gone: replacing it again, or replacing a removed item, is a 404.
    gone = client.put(f"/api/queue/{old['id']}", {"item": item()})
    assert gone.status == 404 and gone.json["code"] == "queue_item_not_found"
    assert client.put("/api/queue/nonsense", {"item": item()}).status == 404
    # Validated like an added item.
    bad = client.put(f"/api/queue/{new['id']}", {"item": item(copies=0)})
    assert bad.status == 422 and "item.copies must be between 1" in bad.json["error"]
    assert client.put(f"/api/queue/{new['id']}", {}).status == 422
    assert client.get("/api/queue").json["count"] == 3


@pytest.mark.parametrize(
    ("body", "fragment"),
    [
        ({}, "items must be a non-empty array"),
        ({"items": []}, "items must be a non-empty array"),
        ({"items": [{"vars": {}}]}, "items[0]: template must be a JSON object"),
        ({"items": [item(template={**TEMPLATE, "name": ""})]}, "items[0]: template.name"),
        ({"items": [item(copies=0)]}, "items[0].copies must be between 1"),
        ({"items": [item(copies="2")]}, "items[0].copies must be an integer"),
        ({"items": [item(vars=["x"])]}, "items[0].vars must be an object"),
        ({"items": [item(vars={"a": {"b": 1}})]}, "items[0].vars.a must be a string"),
        ({"items": [item(slug="../x")]}, "items[0].slug"),
        ({"items": [item(id="abc")]}, "items[0] has unknown keys: id"),
    ],
)
def test_add_validation(client, body, fragment):
    reply = client.post("/api/queue", body)
    assert reply.status == 422, reply.body
    assert fragment in reply.json["error"]
    assert client.get("/api/queue").json["count"] == 0


def test_queue_mutations_need_json_and_a_matching_origin(client):
    raw = client.request(
        "POST", "/api/queue", body=json.dumps({"items": [item()]}).encode(),
        headers={"Content-Type": "text/plain"},
    )
    assert raw.status == 415
    cross = client.post("/api/queue", {"items": [item()]}, headers={"Origin": "http://evil.example"})
    assert cross.status == 403
    cross_delete = client.delete("/api/queue", headers={"Origin": "http://evil.example"})
    assert cross_delete.status == 403


def test_queue_size_is_capped(client, monkeypatch):
    monkeypatch.setattr(store_module, "MAX_QUEUE_ITEMS", 3)
    assert client.post("/api/queue", {"items": [item(), item()]}).status == 201
    full = client.post("/api/queue", {"items": [item(), item()]})
    assert full.status == 409 and full.json["code"] == "queue_full"
    assert client.get("/api/queue").json["count"] == 2


def test_queue_body_limit(client):
    from peelprint.api import body_limit

    assert body_limit("POST", "/api/queue") == 8 * 1024 * 1024
    assert body_limit("DELETE", "/api/queue") == 64 * 1024


def test_printing_with_queue_id_removes_the_item(client, fake):
    created = client.post("/api/queue", {"items": [item(source="mcp"), item()]}).json["items"]
    reply = client.post("/api/printers/dymo/print", print_body(queue_id=created[0]["id"]))
    assert reply.status == 200, reply.body
    assert reply.json["queue_removed"] is True
    assert [i["id"] for i in client.get("/api/queue").json["items"]] == [created[1]["id"]]
    (entry,) = client.get("/api/history").json["history"]
    assert entry["queue_id"] == created[0]["id"] and entry["queue_source"] == "mcp"
    assert len(fake.jobs) == 1

    # Printed already (or removed): refused, and nothing reaches the printer.
    again = client.post("/api/printers/dymo/print", print_body(queue_id=created[0]["id"]))
    assert again.status == 404 and again.json["code"] == "queue_item_not_found"
    bad = client.post("/api/printers/dymo/print", print_body(queue_id="nope"))
    assert bad.status == 422
    assert len(fake.jobs) == 1


def test_a_failed_print_keeps_the_item(client, fake):
    (queued,) = client.post("/api/queue", {"items": [item()]}).json["items"]
    reply = client.post(
        "/api/printers/dymo/print", print_body(queue_id=queued["id"], media="no-such-media")
    )
    assert reply.status >= 400
    assert client.get("/api/queue").json["count"] == 1


def test_corrupt_queue_file_is_moved_aside(tmp_path):
    store = Store(tmp_path)
    store.queue_path.write_text("{not json")
    assert store.queue() == ([], "empty")
    assert list(tmp_path.glob("queue.json.corrupt-*"))
    created, count = store.add_to_queue([store_module.validate_queue_item(item())])
    assert count == 1 and store.queue()[0] == created


def test_one_job_of_queued_labels_skips_those_already_printed(client, fake):
    created = client.post("/api/queue", {"items": [item(), item(), item()]}).json["items"]
    ids = [c["id"] for c in created]
    client.delete(f"/api/queue/{ids[1]}")  # printed elsewhere meanwhile
    body = print_body()
    del body["bitmap_b64"], body["copies"]
    body["pages"] = [{"bitmap_b64": print_body()["bitmap_b64"], "queue_id": i} for i in ids]
    reply = client.post("/api/printers/dymo/print", body)
    assert reply.status == 200, reply.body
    assert reply.json["labels"] == 2 and reply.json["queue_skipped"] == [ids[1]]
    assert reply.json["queue_removed"] == [ids[0], ids[2]]
    assert client.get("/api/queue").json["count"] == 0
    assert len(fake.jobs) == 1 and fake.jobs[0].document.count(b"/Type /Page ") == 2

    duplicate = {**body, "pages": [body["pages"][0], body["pages"][0]]}
    assert client.post("/api/printers/dymo/print", duplicate).status == 422
    # Every label gone: nothing is sent.
    gone = client.post("/api/printers/dymo/print", body)
    assert gone.status == 404 and gone.json["code"] == "queue_item_not_found"
    assert len(fake.jobs) == 1


def test_a_pages_job_keeps_its_reply_shape_and_order(client, fake):
    created = client.post("/api/queue", {"items": [item(), item(), item()]}).json["items"]
    a, b, c = (x["id"] for x in created)
    bitmap = print_body()["bitmap_b64"]
    body = print_body()
    del body["bitmap_b64"], body["copies"]

    # Listed in another order than the queue's: queue_removed follows the request.
    body["pages"] = [{"bitmap_b64": bitmap, "queue_id": i} for i in (c, a)]
    reply = client.post("/api/printers/dymo/print", body)
    assert reply.status == 200, reply.body
    assert reply.json["queue_removed"] == [c, a]

    # One label left of two: still a pages reply, copies still repeated pages.
    body["pages"] = [
        {"bitmap_b64": bitmap, "queue_id": a},
        {"bitmap_b64": bitmap, "queue_id": b, "copies": 2},
    ]
    reply = client.post("/api/printers/dymo/print", body)
    assert reply.status == 200, reply.body
    assert reply.json["queue_removed"] == [b] and reply.json["queue_skipped"] == [a]
    assert reply.json["history_id"] is None and len(reply.json["history_ids"]) == 1
    assert reply.json["copies"] == 1 and reply.json["pages"] == 2
