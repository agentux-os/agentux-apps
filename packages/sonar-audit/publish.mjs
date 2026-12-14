/**
 * Publishes a Sonar scan (findings + CycloneDX CBOM) to an `agentux-command` run.
 */
export async function publishSonarReport({ baseUrl, orgId, runId, token = '', scan, fetchImpl = fetch }) {
  if (!baseUrl) throw new Error('baseUrl is required');
  if (!orgId) throw new Error('orgId is required');
  if (!runId) throw new Error('runId is required');
  if (!scan || !Array.isArray(scan.findings)) throw new Error('scan with findings array is required');

  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/v1/organizations/${encodeURIComponent(orgId)}/runs/${encodeURIComponent(runId)}/sonar-report`;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetchImpl(endpoint, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      scannedFiles: scan.scannedFiles ?? 0,
      generatedAt: scan.generatedAt,
      findings: scan.findings,
      cbom: scan.cbom ?? null
    })
  });

  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.error?.message || body?.error || `Failed to publish Sonar report (${response.status})`);
  }
  return body;
}
