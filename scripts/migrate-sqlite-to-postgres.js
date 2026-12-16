require("dotenv").config();
const Database = require("better-sqlite3");
const { Pool } = require("pg");
const fs = require("fs");
const path = require("path");

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const sqlitePath = process.env.DATABASE_PATH || path.join(process.cwd(), "mydb.sqlite");
  if (!fs.existsSync(sqlitePath)) throw new Error("SQLite file not found: " + sqlitePath);
  const source = new Database(sqlitePath, { readonly: true });
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === "disable" ? false : { rejectUnauthorized: false } });
  const client = await pool.connect();
  const tables = ["users","tasks","token_blacklist","auth_sessions","user_tasks"];
  const counts = {};
  try {
    await client.query(fs.readFileSync(path.join(__dirname,"..","db","postgres-schema.sql"),"utf8"));
    await client.query("BEGIN");
    for (const table of tables) {
      const exists = source.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
      if (!exists) { counts[table]=0; continue; }
      const rows = source.prepare("SELECT * FROM " + table).all();
      counts[table]=rows.length;
      for (const row of rows) {
        const cols=Object.keys(row);
        const vals=cols.map(k=>row[k]);
        const placeholders=cols.map((_,i)=>"$"+(i+1)).join(",");
        const updates=cols.filter(k=>k!=="id" && k!=="token" && k!=="jti").map(k=>k+"=EXCLUDED."+k);
        const conflict=table==="users" ? "ON CONFLICT DO NOTHING" :
          table==="tasks" || table==="user_tasks" ? "ON CONFLICT(id) DO NOTHING" :
          table==="token_blacklist" ? "ON CONFLICT(token) DO NOTHING" : "ON CONFLICT(jti) DO NOTHING";
        await client.query("INSERT INTO "+table+" ("+cols.join(",")+") VALUES ("+placeholders+") "+conflict,vals);
      }
    }
    for (const table of ["users","tasks","user_tasks"]) {
      await client.query("SELECT setval(pg_get_serial_sequence($1,'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "+table+"),1),1), EXISTS(SELECT 1 FROM "+table+"))",["public."+table]);
    }
    const dest={};
    for (const table of tables) {
      const result=await client.query("SELECT COUNT(*)::int AS count FROM "+table);
      dest[table]=result.rows[0].count;
    }
    await client.query("COMMIT");
    console.log(JSON.stringify({sourceCounts:counts,destinationCounts:dest},null,2));
    for (const table of tables) if ((counts[table]||0) > (dest[table]||0)) throw new Error("Destination row count is lower for "+table);
  } catch(err) { await client.query("ROLLBACK"); throw err; }
  finally { client.release(); await pool.end(); source.close(); }
}
main().catch(err=>{console.error(err);process.exitCode=1;});
