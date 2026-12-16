# PeelPrint container image.
#
# Build from the repository root:
#   docker build -f contrib/Dockerfile -t peelprint .
#
# Run:
#   docker run -d --name peelprint -p 8080:8080 \
#     -v peelprint-data:/data \
#     -v "$PWD/config.toml:/etc/peelprint/config.toml:ro" \
#     peelprint
#
# The container needs no CUPS and no USB access: it reaches the printer over
# IPP. State lives in /data. The configuration is read from
# /etc/peelprint/config.toml (or /data/config.toml, if you put one there).

FROM python:3.13-slim AS build
WORKDIR /src
COPY pyproject.toml README.md LICENSE ./
COPY peelprint ./peelprint
RUN pip wheel --no-cache-dir --no-deps --wheel-dir /wheels .

FROM python:3.13-slim
COPY --from=build /wheels /wheels
RUN pip install --no-cache-dir --no-compile /wheels/*.whl \
    && rm -rf /wheels \
    && useradd --system --uid 10001 --user-group --home-dir /data --no-create-home \
        --shell /usr/sbin/nologin peelprint \
    && install -d -o peelprint -g peelprint -m 0750 /data

ENV PEELPRINT_DATA=/data \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

USER 10001:10001
WORKDIR /data
VOLUME /data
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=3)"]

ENTRYPOINT ["peelprint"]
CMD ["serve"]
