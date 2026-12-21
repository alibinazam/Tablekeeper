# Run Tablekeeper Stage 1

Build the image from this directory:

```sh
docker build -t tablekeeper-stage-1 .
```

Start it on port 8080:

```sh
docker run --rm -e PORT=8080 -p 8080:8080 tablekeeper-stage-1
```

The service listens on `0.0.0.0`. It is ready when `GET /health` returns
`{"status":"ok"}`.
