declare const __STARFALL_ASSET_DIRECTORY__: string;

const directory = typeof __STARFALL_ASSET_DIRECTORY__ === 'string' ? __STARFALL_ASSET_DIRECTORY__ : 'assets/';
let workerBaseUrl: string | undefined;

export function setWorkerAssetBase(url: string): void {
  workerBaseUrl = url;
}

export function assetUrl(path: string): URL {
  return new URL(directory + path, workerBaseUrl ?? document.baseURI);
}
