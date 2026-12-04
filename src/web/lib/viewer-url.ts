/* The address the browser view is framed with. The KasmVNC viewer left on its own asks the session
   to resize itself to the frame, which in a narrow panel leaves the picture unpainted and the
   desktop clipped; scaling the picture locally shows the whole browser, and connecting on its own
   skips the viewer's connect screen. A relative address is left as it is. */
export function viewerFrameUrl(url: string): string {
  try {
    const address = new URL(url);
    address.searchParams.set('autoconnect', '1');
    address.searchParams.set('resize', 'scale');
    return address.toString();
  } catch {
    return url;
  }
}
