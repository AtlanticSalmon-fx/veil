// Filled in by scripts/selfhost.mjs from migrations/*.sql, in file name order.
declare module "veil:migrations" {
  const migrations: { name: string; sql: string }[];
  export default migrations;
}
