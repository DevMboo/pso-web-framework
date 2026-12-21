//! SQL migrations, applied at start: files `V<version>__<name>.sql` in the service's `migrations` folder, in version order.
//!
//! * Append-only: an applied migration whose file changed, or disappeared, stops the start (fix forward with a new migration).
//! * A file older than the last applied version that was never applied stops the start (no out-of-order history).
//! * Each migration runs in its own transaction together with its history row, so it is applied completely or not at all. (A statement
//!   PostgreSQL refuses in a transaction, such as `CREATE INDEX CONCURRENTLY`, needs its own tool.)
//! * Replicas starting together take a PostgreSQL advisory lock: one applies, the others then find the work done.
//! * The checksum is the SHA-256 of the file with line ends normalized, so a Windows checkout does not change it.

use std::path::Path;
use std::time::Instant;

use ring::digest;

use crate::conn::Connection;
use crate::error::DataError;

/// The history table.
pub const HISTORY_TABLE: &str = "pso_schema_history";
/// The advisory lock key (`pso_migr` in ASCII).
const LOCK_KEY: i64 = 0x7073_6f5f_6d69_6772;

/// One migration file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Migration {
    /// The version (`V7__...` is 7).
    pub version: i64,
    /// The name after `__`.
    pub name: String,
    /// The SQL.
    pub sql: String,
    /// The SHA-256 of the SQL with `\n` line ends, in hex.
    pub checksum: String,
}

impl Migration {
    /// A migration from its file name and content.
    ///
    /// # Errors
    /// A file name that is not `V<version>__<name>.sql`.
    pub fn new(file_name: &str, sql: &str) -> Result<Migration, DataError> {
        let invalid =
            || DataError::Migration(format!("{file_name}: a migration is named V<version>__<name>.sql, such as V1__create_products.sql"));
        let stem = file_name.strip_suffix(".sql").ok_or_else(invalid)?;
        let (version, name) = stem.strip_prefix('V').and_then(|s| s.split_once("__")).ok_or_else(invalid)?;
        if version.is_empty() || !version.bytes().all(|b| b.is_ascii_digit()) || name.is_empty() {
            return Err(invalid());
        }
        let version = version.parse::<i64>().map_err(|_| invalid())?;
        if version < 1 {
            return Err(invalid());
        }
        let sql = sql.replace("\r\n", "\n");
        let checksum = pso_core::ids::hex(digest::digest(&digest::SHA256, sql.as_bytes()).as_ref());
        Ok(Migration { version, name: name.to_owned(), sql, checksum })
    }
}

/// The migrations of a folder, in version order. Files that do not end in `.sql` (a README, `.gitkeep`) are ignored.
///
/// # Errors
/// An unreadable folder or file, a misnamed `.sql` file, or two files with one version.
pub fn load_dir(dir: &Path) -> Result<Vec<Migration>, DataError> {
    let entries = std::fs::read_dir(dir).map_err(|e| DataError::Migration(format!("{}: {}", dir.display(), e.kind())))?;
    let mut migrations = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| DataError::Migration(format!("{}: {}", dir.display(), e.kind())))?;
        let file_name = entry.file_name().to_string_lossy().into_owned();
        // a .SQL file is read too, so a misnamed migration is reported instead of silently skipped
        if !Path::new(&file_name).extension().is_some_and(|e| e.eq_ignore_ascii_case("sql")) {
            continue;
        }
        let sql = std::fs::read_to_string(entry.path()).map_err(|e| DataError::Migration(format!("{file_name}: {}", e.kind())))?;
        migrations.push(Migration::new(&file_name, &sql)?);
    }
    migrations.sort_by_key(|m| m.version);
    if let Some(pair) = migrations.windows(2).find(|w| w[0].version == w[1].version) {
        return Err(DataError::Migration(format!("two migrations have version {}", pair[0].version)));
    }
    Ok(migrations)
}

/// Applies the pending migrations; returns the versions applied now.
///
/// # Errors
/// [`DataError::Migration`] for a history that does not match the files, or the failure of a migration (nothing of it is kept).
pub async fn migrate(connection: &mut Connection, migrations: &[Migration]) -> Result<Vec<i64>, DataError> {
    // the lock comes first: even CREATE TABLE IF NOT EXISTS is not safe between sessions running it at the same time
    connection.query("SELECT pg_advisory_lock($1)", &[&LOCK_KEY]).await?;
    let result = apply(connection, migrations).await;
    let unlocked = connection.query("SELECT pg_advisory_unlock($1)", &[&LOCK_KEY]).await;
    let applied = result?;
    unlocked?;
    Ok(applied)
}

async fn apply(connection: &mut Connection, migrations: &[Migration]) -> Result<Vec<i64>, DataError> {
    connection
        .batch(&format!(
            "CREATE TABLE IF NOT EXISTS {HISTORY_TABLE} (version bigint PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, \
             applied_at timestamptz NOT NULL DEFAULT now(), duration_ms bigint NOT NULL)"
        ))
        .await?;
    let history = connection.query(&format!("SELECT version, name, checksum FROM {HISTORY_TABLE} ORDER BY version"), &[]).await?;
    let mut last_applied = 0;
    for row in &history {
        let version: i64 = row.get("version")?;
        let checksum: String = row.get("checksum")?;
        let file = migrations
            .iter()
            .find(|m| m.version == version)
            .ok_or_else(|| DataError::Migration(format!("V{version} was applied but its file is missing (migrations are append-only)")))?;
        if file.checksum != checksum {
            return Err(DataError::Migration(format!(
                "V{version}__{} changed after it was applied (migrations are append-only: add a new one instead)",
                file.name
            )));
        }
        last_applied = last_applied.max(version);
    }
    let applied_versions: Vec<i64> = history.iter().filter_map(|r| r.get::<i64>("version").ok()).collect();
    let pending: Vec<&Migration> = migrations.iter().filter(|m| !applied_versions.contains(&m.version)).collect();
    if let Some(old) = pending.iter().find(|m| m.version < last_applied) {
        return Err(DataError::Migration(format!(
            "V{}__{} is older than the last applied migration V{last_applied} (give it a higher version)",
            old.version, old.name
        )));
    }
    let mut applied = Vec::new();
    for migration in pending {
        let started = Instant::now();
        let mut transaction = connection.transaction().await?;
        transaction
            .batch(&migration.sql)
            .await
            .map_err(|e| DataError::Migration(format!("V{}__{} failed: {e}", migration.version, migration.name)))?;
        let duration_ms = i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);
        transaction
            .execute(
                &format!("INSERT INTO {HISTORY_TABLE} (version, name, checksum, duration_ms) VALUES ($1, $2, $3, $4)"),
                &[&migration.version, &migration.name, &migration.checksum, &duration_ms],
            )
            .await?;
        transaction.commit().await?;
        applied.push(migration.version);
    }
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::Migration;

    #[test]
    fn reads_file_names() {
        let m = Migration::new("V12__create_products.sql", "CREATE TABLE t ();\r\n").unwrap();
        assert_eq!((m.version, m.name.as_str(), m.sql.as_str()), (12, "create_products", "CREATE TABLE t ();\n"));
        assert_eq!(
            m.checksum,
            Migration::new("V12__create_products.sql", "CREATE TABLE t ();\n").unwrap().checksum,
            "line ends do not count"
        );
        for bad in ["create.sql", "V__x.sql", "V1_x.sql", "V1__.sql", "Vx__y.sql", "V0__zero.sql", "V1__x.txt", "v1__x.sql"] {
            assert!(Migration::new(bad, "").is_err(), "{bad}");
        }
    }
}
