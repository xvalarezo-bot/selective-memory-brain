# Image for the scheduled backup job (Cloud Run job). Build it from this
# folder: gcloud run jobs deploy ... --source backup (see docs/BACKUP.md).
# pg_dump must be at least the server's major version; Supabase runs 17.
FROM postgres:17-bookworm
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# export.sh reads the table list and the dump check from its own folder.
COPY export.sh tables.txt validate-dump.awk /opt/smb-backup/
RUN chmod 0755 /opt/smb-backup/export.sh && chmod 0644 /opt/smb-backup/tables.txt /opt/smb-backup/validate-dump.awk
USER postgres
WORKDIR /tmp
ENTRYPOINT ["/opt/smb-backup/export.sh"]
