// ChecksOps staging: the Procore side panel (ops/deployment-guard/STAGING_PROCORE_PANEL_FRAME.md).
// Viewer request on the cache behavior /integrations/procore/panel* of E1CG52WRQZI7X1 only. The panel
// page has no S3 object of its own; serving /index.html here, instead of through the 403/404 error
// page, keeps the response on this behavior, so its response headers policy (frame-ancestors with
// Procore) is the one the browser gets. Any other path under the pattern is passed on unchanged.
function handler(event) {
  var request = event.request;
  if (request.uri === '/integrations/procore/panel' || request.uri === '/integrations/procore/panel/') {
    request.uri = '/index.html';
  }
  return request;
}
