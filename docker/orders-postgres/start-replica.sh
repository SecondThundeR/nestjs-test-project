#!/bin/sh
set -eu

if [ ! -s "$PGDATA/PG_VERSION" ]; then
  # Provision the role on existing primary volumes as well as fresh ones.
  PGPASSWORD="$POSTGRES_PASSWORD" psql --no-password --set=ON_ERROR_STOP=1 \
    --host="$ORDERS_DB_PRIMARY_HOST" --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" <<'SQL'
\getenv replica_password ORDERS_DB_REPLICATION_PASSWORD
SELECT 'CREATE ROLE orders_replicator' WHERE NOT EXISTS (
  SELECT FROM pg_roles WHERE rolname = 'orders_replicator'
) \gexec
ALTER ROLE orders_replicator WITH REPLICATION LOGIN PASSWORD :'replica_password';
SQL

  # Stage the backup so an interrupted bootstrap can be retried safely.
  backup_dir="$PGDATA.bootstrap"
  install -d -o postgres -g postgres -m 0700 "$(dirname "$PGDATA")"
  rm -rf -- "$backup_dir"
  install -d -o postgres -g postgres -m 0700 "$backup_dir"
  passfile=/var/lib/postgresql/.orders-replication-pgpass
  escaped_password=$(printf '%s' "$ORDERS_DB_REPLICATION_PASSWORD" | sed 's/[\\:]/\\&/g')
  umask 077
  printf '%s:5432:replication:orders_replicator:%s\n' "$ORDERS_DB_PRIMARY_HOST" "$escaped_password" > "$passfile"
  chown postgres:postgres "$passfile"

  gosu postgres pg_basebackup --no-password --write-recovery-conf --wal-method=stream \
    --dbname="host=$ORDERS_DB_PRIMARY_HOST port=5432 user=orders_replicator application_name=orders-db-replica passfile=$passfile" \
    --pgdata="$backup_dir"
  mv -T -- "$backup_dir" "$PGDATA"
fi

exec docker-entrypoint.sh postgres
