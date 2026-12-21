# The deployer worker. Build it from the deployer/ directory, after `go mod tidy`
# has created go.sum:
#
#   docker build -t ghcr.io/<you>/deployer:latest deployer/
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -o /out/worker ./cmd/worker

FROM alpine:3.22
# docker-cli and docker-cli-compose are only used in local mode.
RUN apk add --no-cache ca-certificates docker-cli docker-cli-compose
COPY --from=build /out/worker /usr/local/bin/worker
COPY scripts/compose-deploy.sh /usr/local/share/deployer/compose-deploy.sh
ENTRYPOINT ["/usr/local/bin/worker"]
