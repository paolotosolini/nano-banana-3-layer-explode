import * as THREE from "three";
import type { LayerInfo } from "../../shared/layers";

/** Decodes off the main thread; premultiplied alpha avoids dark fringes on cutout edges. */
const loader = new THREE.ImageBitmapLoader().setOptions({ imageOrientation: "flipY", premultiplyAlpha: "premultiply" });

/** Load every layer's display texture (in the given order) and upload it to the GPU. */
export function loadLayerTextures(
  layers: LayerInfo[],
  maxAnisotropy: number,
  upload: (tex: THREE.Texture) => void,
  onProgress?: (loaded: number, total: number) => void,
): Promise<THREE.Texture[]> {
  let loaded = 0;
  return Promise.all(
    layers.map(async (info) => {
      const bitmap = await loader.loadAsync(info.textureUrl ?? info.imageUrl);
      const tex = new THREE.Texture(bitmap as ImageBitmap);
      tex.flipY = false; // already flipped while decoding
      tex.premultiplyAlpha = false; // already premultiplied while decoding
      tex.needsUpdate = true;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.anisotropy = maxAnisotropy;
      upload(tex);
      onProgress?.(++loaded, layers.length);
      return tex;
    }),
  );
}

export function disposeTexture(tex: THREE.Texture) {
  (tex.image as ImageBitmap | undefined)?.close?.();
  tex.dispose();
}
