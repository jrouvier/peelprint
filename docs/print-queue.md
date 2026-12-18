# Print queue

Labels can be collected and printed together later. **Queue** next to Print
adds the open label with its last-used values and the copies; in the
[print form](printing.md), **Add to queue** adds the label, or one label per row of a CSV batch.
The badge next to Queue counts what is waiting; it opens the **Queue** tab of
the Queue, jobs and history panel, which lists every label with a preview, its
values, copies and where it came from, and has Edit, Remove, Clear and
**Print all**.

Click a label's preview to see it full size, exactly as it will print.
**Edit** opens the queued label in the editor; change the design or its
values, then **Update in queue** puts it back in the same place.

- The queue lives on the server (`queue.json` in the data directory) and is
  shared by every browser and by the [MCP server](mcp.md). The page polls
  it, so labels added elsewhere appear without a reload.
- Each queued label is a snapshot of its template: editing or deleting the
  template afterwards does not change what prints.
- Print all renders every label first, with the same checks as a batch: a
  label that would print wrong (a barcode that cannot encode its data, a
  missing image, a label size the selected printer does not have) blocks the
  run and is named; softer problems ask "Print anyway".
- Labels of one size are sent together as one job, so the printer feeds them
  one after another without stopping. Each one leaves the queue as soon as the
  printer accepts it, so a run that was stopped, or failed, resumes with what
  is left.
- When the queue holds more than one label size, the labels for the roll in
  the printer print first. Before each other size, Print all pauses and asks
  you to change the roll; **Stop** keeps the rest queued for later.
- The queue holds at most 500 labels. History entries record that a print came
  from the queue.
