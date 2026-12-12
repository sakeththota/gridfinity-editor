# Gridfinity layout editor. Python standard library only: no pip install, no build step.
FROM python:3.14-alpine

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/data

WORKDIR /app
COPY server ./server
COPY public ./public

# Run as an unprivileged user that owns the data volume.
RUN adduser -D -H -u 1000 app && mkdir -p /data && chown app:app /data
USER app
VOLUME /data
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/api/health" || exit 1

CMD ["python", "-m", "server"]
