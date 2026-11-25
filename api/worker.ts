import { app } from "./main.ts";
import { waitWebhooks } from "./routes/webhooks.ts";

type AssetFetcher = {
  fetch: (req: Request) => Promise<Response>;
};

type WorkerEnv = Record<string, string | AssetFetcher | undefined> & {
  ASSETS?: AssetFetcher;
};

const syncEnv = (env: WorkerEnv) => {
  Object.entries(env).forEach(([k, v]) => {
    if (typeof v === "string") {
      Deno.env.set(k, v);
    }
  });
};

type ExecutionContext = {
  waitUntil?: (promise: Promise<unknown>) => void;
};

const isApiPath = (pathname: string): boolean =>
  pathname === "/health" ||
  pathname === "/llms.txt" ||
  pathname === "/register-identity" ||
  pathname.startsWith("/api/");

const serveDocAsset = async (
  req: Request,
  url: URL,
  assets: AssetFetcher,
): Promise<Response | null> => {
  if (req.method !== "GET" && req.method !== "HEAD") return null;

  const rscTxtMatch = url.pathname.match(/^\/app\/doc\/([^/]+)\.txt$/);
  if (rscTxtMatch) {
    const res = await assets.fetch(new Request(new URL("/app/doc/_.txt", url), req));
    if (res.ok) return res;
  }

  const rscSubMatch = url.pathname.match(/^\/app\/doc\/([^/]+)\/(.+)$/);
  if (rscSubMatch) {
    const res = await assets.fetch(
      new Request(new URL(`/app/doc/_/${rscSubMatch[2]}`, url), req),
    );
    if (res.ok) return res;
  }

  const pageMatch = url.pathname.match(/^\/app\/doc\/([^/]+)\/?$/);
  if (pageMatch) {
    const res = await assets.fetch(new Request(new URL("/app/doc/_", url), req));
    if (res.ok) return res;
  }

  return null;
};

export const worker = {
  fetch: async (
    req: Request,
    env: WorkerEnv,
    ctx?: ExecutionContext,
  ) => {
    syncEnv(env);
    const url = new URL(req.url);

    if (isApiPath(url.pathname)) {
      const response = await app.fetch(req);
      ctx?.waitUntil?.(waitWebhooks());
      return response;
    }

    if (env.ASSETS) {
      const docAsset = await serveDocAsset(req, url, env.ASSETS);
      if (docAsset) return docAsset;
      return await env.ASSETS.fetch(req);
    }

    const response = await app.fetch(req);
    ctx?.waitUntil?.(waitWebhooks());
    return response;
  },
};

export default worker;
