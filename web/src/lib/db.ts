import { init } from "@instantdb/react";
import schema from "../../instant.schema";

const APP_ID =
  process.env.NEXT_PUBLIC_INSTANT_APP_ID ||
  "61bedee5-2c95-4e5a-9e20-9531182b18fc";

const db = init({ appId: APP_ID, schema });

export default db;
