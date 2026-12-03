# syntax=docker/dockerfile:1

# ---- build: static, stripped Go binary ----
FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod ./
RUN go mod download
COPY *.go ./
ARG TARGETOS TARGETARCH
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w -buildid=" -o /out/rpi-api .

# ---- runtime: ssh + sshpass only ----
FROM alpine:3.22
RUN apk add --no-cache openssh-client-default sshpass \
 && adduser -D -H -h /home/app -u 10001 app \
 && mkdir -p /home/app/.ssh /app \
 && chown app:app /home/app/.ssh \
 && chmod 700 /home/app/.ssh
COPY --from=build /out/rpi-api /usr/local/bin/rpi-api

# Runs as an unprivileged user. Host keys are remembered in this volume.
USER app
ENV HOME=/home/app
WORKDIR /app
VOLUME /home/app/.ssh
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/rpi-api"]
