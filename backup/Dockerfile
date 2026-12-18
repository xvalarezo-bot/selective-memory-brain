# Image for the scheduled backup job (Cloud Run job). Build it from this
# folder: gcloud run jobs deploy ... --source backup (see docs/BACKUP.md).
# pg_dump must be at least the server's major version; Supabase runs 17.
FROM postgres:17-bookworm
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY export.sh /usr/local/bin/smb-export
RUN chmod 0755 /usr/local/bin/smb-export
USER postgres
WORKDIR /tmp
ENTRYPOINT ["/usr/local/bin/smb-export"]
