const http = require("http");
const puppeteer = require("puppeteer-core");

const BROWSERBASE_API_KEY = process.env.BROWSERBASE_API_KEY;
const RELAY_API_KEY = process.env.RELAY_API_KEY || "traffic-relay-2026";
const PROXY_USER = process.env.PROXY_USER || "gtwkcntn";
const PROXY_PASS = process.env.PROXY_PASS || "hf09uofms4dg";

// Country code to Browserbase geolocation mapping
const GEO_MAP = {
  GB: { country: "GB", city: "LONDON" },
  US: { country: "US", city: "NEW_YORK" },
  FR: { country: "FR", city: "PARIS" },
  DE: { country: "DE", city: "FRANKFURT" },
  IE: { country: "IE", city: "DUBLIN" },
  ES: { country: "ES", city: "MADRID" },
  IT: { country: "IT", city: "MILAN" },
  PL: { country: "PL", city: "WARSAW" },
  NL: { country: "NL", city: "AMSTERDAM" },
  TR: { country: "TR", city: "ISTANBUL" },
  ZA: { country: "ZA", city: "JOHANNESBURG" },
  BR: { country: "BR", city: "SAO_PAULO" },
  SG: { country: "SG", city: "SINGAPORE" },
  CA: { country: "CA", city: "TORONTO" },
  AT: { country: "AT", city: "VIENNA" },
  CH: { country: "CH", city: "ZURICH" },
  SE: { country: "SE", city: "STOCKHOLM" },
  FI: { country: "FI", city: "HELSINKI" },
  RO: { country: "RO", city: "BUCHAREST" },
  CZ: { country: "CZ", city: "PRAGUE" },
  SI: { country: "SI", city: "LJUBLJANA" },
  RS: { country: "RS", city: "BELGRADE" },
  UA: { country: "UA", city: "KYIV" },
  SK: { country: "SK", city: "BRATISLAVA" },
  LV: { country: "LV", city: "RIGA" },
};

async function createSession(proxyConfig) {
  const opts = {};
  if (proxyConfig) {
    opts.proxies = [proxyConfig];
  }
  const res = await fetch("https://api.browserbase.com/v1/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-bb-api-key": BROWSERBASE_API_KEY },
    body: JSON.stringify(opts),
  });
  return res.json();
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", browserbase: !!BROWSERBASE_API_KEY }));
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  const auth = req.headers.authorization;
  if (auth !== "Bearer " + RELAY_API_KEY) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Unauthorized" }));
    return;
  }

  let body = "";
  for await (const chunk of req) body += chunk;

  let params;
  try { params = JSON.parse(body); } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Invalid JSON" }));
    return;
  }

  const { targetUrl, proxyHost, proxyPort, countryCode, headers, timeoutMs } = params;
  if (!targetUrl) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "targetUrl required" }));
    return;
  }

  const timeout = timeoutMs || 30000;
  let sessionId = null;
  let usedProxyType = "none";

  try {
    // Try proxy configs in order: Browserbase geolocation -> WebShare external -> no proxy
    const proxyConfigs = [];
    
    if (countryCode && GEO_MAP[countryCode]) {
      proxyConfigs.push({ type: "browserbase", geolocation: GEO_MAP[countryCode] });
    }
    if (proxyHost && proxyPort) {
      proxyConfigs.push({ type: "external", server: "http://" + proxyHost + ":" + proxyPort, username: PROXY_USER, password: PROXY_PASS });
    }
    proxyConfigs.push(null); // no proxy fallback

    let session = null;
    for (const config of proxyConfigs) {
      session = await createSession(config);
      if (session.connectUrl) {
        if (config && config.type === "browserbase") usedProxyType = "browserbase";
        else if (config && config.type === "external") usedProxyType = "webshare";
        else usedProxyType = "none";
        break;
      }
      // Log and try next
      if (config) {
        console.log("Proxy failed (" + config.type + "):", JSON.stringify(session).substring(0, 200));
      }
    }

    sessionId = session.id;
    if (!session.connectUrl) {
      throw new Error("Could not create session: " + JSON.stringify(session));
    }

    // Connect via CDP
    const browser = await puppeteer.connect({
      browserWSEndpoint: session.connectUrl,
      defaultViewport: null,
    });

    const page = await browser.newPage();
    if (headers && headers["User-Agent"]) await page.setUserAgent(headers["User-Agent"]);

    const extraHeaders = {};
    if (headers && headers["Accept-Language"]) extraHeaders["Accept-Language"] = headers["Accept-Language"];
    if (headers && headers["Accept"]) extraHeaders["Accept"] = headers["Accept"];
    if (Object.keys(extraHeaders).length > 0) await page.setExtraHTTPHeaders(extraHeaders);

    const start = Date.now();
    const referer = headers && headers["Referer"] ? headers["Referer"] : undefined;

    const navResponse = await page.goto(targetUrl, {
      waitUntil: "networkidle2",
      timeout: timeout,
      referer: referer,
    });

    // Wait for analytics scripts to fire
    await new Promise((r) => setTimeout(r, 2500));

    const elapsed = Date.now() - start;
    const status = navResponse ? navResponse.status() : 0;
    let pageTitle = "";
    try { pageTitle = await page.title(); } catch {}

    await browser.close();

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: status >= 200 && status < 400,
      status: status,
      time: elapsed,
      pageTitle: pageTitle,
      proxied: usedProxyType !== "none",
      proxyType: usedProxyType,
      browser: true,
    }));
  } catch (err) {
    if (sessionId) {
      try {
        await fetch("https://api.browserbase.com/v1/sessions/" + sessionId + "/update", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-bb-api-key": BROWSERBASE_API_KEY },
          body: JSON.stringify({ status: "REQUEST_RELEASE" }),
        });
      } catch {}
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: false,
      status: 0,
      time: 0,
      error: String(err.message || err),
      proxied: usedProxyType !== "none",
      proxyType: usedProxyType,
      browser: false,
    }));
  }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log("Browser relay running on port " + PORT);
  console.log("Browserbase API key configured: " + !!BROWSERBASE_API_KEY);
});
