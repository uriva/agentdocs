import { init } from "@instantdb/react";
import schema from "../../instant.schema";

const APP_ID =
  process.env.NEXT_PUBLIC_INSTANT_APP_ID ||
  "61bedee5-2c95-4e5a-9e20-9531182b18fc";

const db = init({
  appId: APP_ID,
  schema,
  apiURI:
    process.env.NEXT_PUBLIC_INSTANT_API_URI || "https://api.instantdb.uriv.me",
  websocketURI:
    process.env.NEXT_PUBLIC_INSTANT_WEBSOCKET_URI ||
    "wss://api.instantdb.uriv.me/runtime/session",
});

export default db;
