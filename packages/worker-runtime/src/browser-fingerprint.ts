/**
 * Fabric Chromium runs on servers without a GPU, so WebGL falls back to
 * SwiftShader and reports it as the unmasked renderer. Bot checks treat
 * "SwiftShader" (like "llvmpipe") as proof of automation and serve a block page
 * or a decoy. Every Fabric page therefore reports a realistic GPU matching the
 * active navigator platform/User-Agent (Linux Mesa by default, Direct3D11 on
 * Windows, Apple Metal on macOS, Apple GPU on iOS, Adreno on Android), and
 * masks any software-renderer string leaked through gl.RENDERER as well. Only
 * the vendor/renderer identification strings change; rendering and every other
 * WebGL parameter stay real.
 */
export const WEBGL_VENDOR = "Google Inc. (Intel)";
export const WEBGL_RENDERER = "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)";

export const WEBGL_IDENTITIES = {
  linux: { vendor: WEBGL_VENDOR, renderer: WEBGL_RENDERER },
  windows: { vendor: "Google Inc. (Intel)", renderer: "ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)" },
  macos: { vendor: "Google Inc. (Apple)", renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)" },
  ios: { vendor: "Apple Inc.", renderer: "Apple GPU" },
  android: { vendor: "Qualcomm", renderer: "Adreno (TM) 740" },
} as const;

export function webglIdentityForPlatform(platform: string, userAgent = ""): { vendor: string; renderer: string } {
  const combined = `${platform} ${userAgent}`;
  if (/\b(?:iPhone|iPad|iPod)\b/i.test(combined)) return WEBGL_IDENTITIES.ios;
  if (/\bAndroid\b/i.test(combined)) return WEBGL_IDENTITIES.android;
  if (/\b(?:Win32|Win64|Windows)\b/i.test(combined)) return WEBGL_IDENTITIES.windows;
  if (/\b(?:MacIntel|Macintosh|Mac OS X)\b/i.test(combined)) return WEBGL_IDENTITIES.macos;
  return WEBGL_IDENTITIES.linux;
}

/**
 * Main-world document-start script. getParameter is wrapped in a Proxy so the
 * function keeps its native name and length, and Function.prototype.toString
 * reports the original's `[native code]` source for it (a bare Proxy prints as
 * an anonymous function). No marker property is left for a page to find.
 * Applying it twice to one document only nests a second transparent Proxy.
 */
export const BROWSER_FINGERPRINT_SCRIPT = `(() => {
  const VENDOR = 0x1f00;
  const RENDERER = 0x1f01;
  const UNMASKED_VENDOR = 0x9245;
  const UNMASKED_RENDERER = 0x9246;
  const SOFTWARE_RENDERER = /swiftshader|llvmpipe|lavapipe|softpipe|basic render driver|software/i;
  const IDENTITIES = ${JSON.stringify(WEBGL_IDENTITIES)};
  const pickIdentity = () => {
    const combined = ((typeof navigator !== 'undefined' && navigator.platform) || '') + ' ' + ((typeof navigator !== 'undefined' && navigator.userAgent) || '');
    if (/\\b(?:iPhone|iPad|iPod)\\b/i.test(combined)) return IDENTITIES.ios;
    if (/\\bAndroid\\b/i.test(combined)) return IDENTITIES.android;
    if (/\\b(?:Win32|Win64|Windows)\\b/i.test(combined)) return IDENTITIES.windows;
    if (/\\b(?:MacIntel|Macintosh|Mac OS X)\\b/i.test(combined)) return IDENTITIES.macos;
    return IDENTITIES.linux;
  };
  const originals = new WeakMap();
  const toString = Function.prototype.toString;
  try {
    Object.defineProperty(Function.prototype, 'toString', {
      configurable: true,
      enumerable: false,
      writable: true,
      value: new Proxy(toString, {
        apply(target, self, args) {
          return Reflect.apply(target, originals.has(self) ? originals.get(self) : self, args);
        },
      }),
    });
    originals.set(Function.prototype.toString, toString);
  } catch (_) {
    // Without the toString bridge the identity still applies.
  }
  for (const context of [globalThis.WebGLRenderingContext, globalThis.WebGL2RenderingContext]) {
    const prototype = context && context.prototype;
    if (!prototype) continue;
    try {
      const getParameter = prototype.getParameter;
      const wrapped = new Proxy(getParameter, {
        apply(target, self, args) {
          const name = args[0];
          if ((name === UNMASKED_VENDOR || name === UNMASKED_RENDERER) && self && self.getExtension('WEBGL_debug_renderer_info')) {
            const id = pickIdentity();
            return name === UNMASKED_VENDOR ? id.vendor : id.renderer;
          }
          const result = Reflect.apply(target, self, args);
          if (name === RENDERER && typeof result === 'string' && SOFTWARE_RENDERER.test(result)) {
            return 'WebKit WebGL';
          }
          if (name === VENDOR && typeof result === 'string' && SOFTWARE_RENDERER.test(result)) {
            return 'WebKit';
          }
          return result;
        },
      });
      originals.set(wrapped, getParameter);
      Object.defineProperty(prototype, 'getParameter', { configurable: true, enumerable: true, writable: true, value: wrapped });
    } catch (_) {
      // A hardened page may freeze the prototype. The session stays usable.
    }
  }
})()`;
