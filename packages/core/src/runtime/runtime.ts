import { Layer } from "effect";
import { NotionLiveLayer, type NotionPort } from "../notion/notion-client.ts";
import { StoreLiveLayer, type StorePort } from "../store/store.ts";
import { UpstreamLiveLayer, type UpstreamPort } from "../upstream/upstream.ts";

export interface LiveRuntimeOptions {
  readonly homeDir?: string;
  readonly configPath?: string;
  readonly notionToken?: string;
  readonly ntnBin?: string;
}

export function makeCoreLiveLayer(
  options?: LiveRuntimeOptions,
): Layer.Layer<NotionPort | StorePort | UpstreamPort> {
  const storeLayer = StoreLiveLayer({
    ...(options?.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options?.configPath ? { configPath: options.configPath } : {}),
  });
  const notionLayer = NotionLiveLayer({
    ...(options?.notionToken ? { notionToken: options.notionToken } : {}),
    ...(options?.ntnBin ? { ntnBin: options.ntnBin } : {}),
    ...(options?.configPath ? { configPath: options.configPath } : {}),
  });
  const upstreamLayer = UpstreamLiveLayer.pipe(Layer.provide(storeLayer));
  return Layer.mergeAll(storeLayer, notionLayer, upstreamLayer);
}
