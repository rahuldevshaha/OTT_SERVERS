const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { rewriteHls } = require("../src/masker/services/manifest.service");
const { makeMaskedUrl, resolveMaskedPath, segmentUrl } = require("../src/masker/services/url.service");
const { resolveMaskedResource } = require("../src/stream/services/url.service");
const app = require("../src/app");
const { refreshSourceMapping } = require("../src/config/sourceMapping");

const fixtureMapping = { "iDen-test": { baseUrl: "https://media.example.test/" } };
function originalManifestPath(url, mappings = fixtureMapping) {
  const u = new URL(url);
  assert.equal(u.pathname.split("/").at(-1), "quality");
  assert.ok(!u.pathname.startsWith("/play/"));
  return resolveMaskedPath(u.pathname.split("/").filter(Boolean), u.search, mappings).targetUrl;
}
function originalMediaPath(url, mappings = fixtureMapping) {
  const u = new URL(url);
  assert.ok(u.pathname.startsWith("/play/"));
  assert.equal(u.pathname.split("/").at(-1), "seg");
  return resolveMaskedResource(u.pathname.slice("/play/".length).split("/"), u.search, mappings).targetUrl;
}
function uri(line) {
  const found = line.match(/URI="([^"]+)"/);
  assert.ok(found, line);
  return found[1];
}

test("HLS variants use quality routes regardless of filename extension", () => {
  const old = process.env.PUBLIC_BASE_URL;
  process.env.PUBLIC_BASE_URL = "https://stream.example.test";
  try {
    const variants = ["quality.txt", "quality.jpg", "quality.png", "quality.woff2", "quality", "quality.m3u8"];
    const master = "#EXTM3U\n" + variants.flatMap(v => [
      "#EXT-X-STREAM-INF:BANDWIDTH=800000", "", "# a comment before the URI", v
    ]).join("\n");
    const rewritten = rewriteHls(master, "https://media.example.test/hls/master.jpg?test=1", "master", fixtureMapping);
    const targets = rewritten.split("\n").filter(x => x.startsWith("https://"));
    assert.deepEqual(targets.map(x => originalManifestPath(x)),
      variants.map(v => "https://media.example.test/hls/" + v + "?test=1"));
  } finally {
    if (old === undefined) delete process.env.PUBLIC_BASE_URL; else process.env.PUBLIC_BASE_URL = old;
  }
});

test("HLS rendition URI tags stay manifests and media/key/map/part tags stay byte resources", () => {
  const old = process.env.PUBLIC_BASE_URL;
  process.env.PUBLIC_BASE_URL = "https://stream.example.test";
  try {
    const input = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",URI="audio.txt"',
      '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=10000,URI="iframe.jpg"',
      '#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=10000,URI="thumbs.png"',
      '#EXT-X-RENDITION-REPORT:URI="next",LAST-MSN=7',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.m3u8"',
      '#EXT-X-SESSION-KEY:METHOD=AES-128,URI="session.m3u8"',
      '#EXT-X-MAP:URI="init.m3u8"',
      '#EXT-X-PART:DURATION=0.5,URI="part.woff2"',
      '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="upcoming.jpg"',
      "#EXTINF:10,",
      "/hls/chunk.woff2?own=2",
      "#EXTINF:10,",
      "segment.m3u8",
      "#EXT-X-ENDLIST"
    ];
    const out = rewriteHls(input.join("\n"), "https://media.example.test/hls/quality.txt?test=1", "quality", fixtureMapping).split("\n");
    for (const [i, name] of [[1, "audio.txt"], [2, "iframe.jpg"], [3, "thumbs.png"], [4, "next"]]) {
      assert.equal(originalManifestPath(uri(out[i])), "https://media.example.test/hls/" + name + "?test=1");
    }
    for (const [i, name] of [[5,"key.m3u8"],[6,"session.m3u8"],[7,"init.m3u8"],[8,"part.woff2"],[9,"upcoming.jpg"]]) {
      assert.equal(originalMediaPath(uri(out[i])), "https://media.example.test/hls/" + name + "?test=1");
    }
    assert.equal(originalMediaPath(out[11]), "https://media.example.test/hls/chunk.woff2?own=2");
    assert.equal(originalMediaPath(out[13]), "https://media.example.test/hls/segment.m3u8?test=1");
    assert.equal(out[14], "#EXT-X-ENDLIST");
  } finally {
    if (old === undefined) delete process.env.PUBLIC_BASE_URL; else process.env.PUBLIC_BASE_URL = old;
  }
});

function listen(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}
function base(server) { return "http://127.0.0.1:" + server.address().port; }
function close(server) {
  server.closeAllConnections();
  return new Promise(resolve => server.close(resolve));
}
test("local master.jpg -> quality.txt -> chunk.woff2 streams original bytes and retains headers/ranges", async t => {
  const media = Buffer.from([0x47, 0x01, 0x02, 0xff, 0x00, 0x47, 0x03, 0x04]);
  const seen = [];
  let receivedFsv;
  const origin = await listen(async (req, res) => {
    const u = new URL(req.url, "http://fixture");
    if (u.pathname === "/mapping") {
      res.writeHead(200, {"Content-Type":"application/json"});
      return res.end(JSON.stringify({"iDen-test":{baseUrl:base(origin)+"/","x-fixture-header":"fixture-only"}}));
    }
    if (u.pathname === "/resolver/MV-994" && req.method === "POST") {
      const chunks=[];
      for await (const chunk of req) chunks.push(chunk);
      receivedFsv=JSON.parse(Buffer.concat(chunks).toString()).FSV;
      res.writeHead(200, {"Content-Type":"application/json"});
      return res.end(JSON.stringify({success:true,data:{sourceId:2,src:base(origin)+"/master.jpg?test=1",type:"hls"}}));
    }
    seen.push({path:u.pathname, query:u.search, header:req.headers["x-fixture-header"], range:req.headers.range});
    if (u.pathname === "/master.jpg") {
      res.writeHead(200, {"Content-Type":"image/jpeg"});
      return res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=600000\nquality.txt\n");
    }
    if (u.pathname === "/quality.txt") {
      res.writeHead(200, {"Content-Type":"text/plain"});
      return res.end("#EXTM3U\n#EXTINF:10,\n/chunk.woff2\n#EXT-X-ENDLIST\n");
    }
    if (u.pathname === "/invalid.m3u8") {
      res.writeHead(200, {"Content-Type":"text/html"});
      return res.end("<html>This is not a playlist.</html>");
    }
    if (u.pathname === "/standard.m3u8") {
      res.writeHead(200, {"Content-Type":"application/vnd.apple.mpegurl"});
      return res.end("#EXTM3U\n#EXTINF:10,\n/chunk.woff2\n#EXT-X-ENDLIST\n");
    }
    if (u.pathname === "/manifest.mpd") {
      res.writeHead(200, {"Content-Type":"application/dash+xml"});
      return res.end('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period><AdaptationSet><Representation id="video"><SegmentTemplate media="chunk-$Number$.m4s" initialization="init.mp4"/></Representation></AdaptationSet></Period></MPD>');
    }
    if (u.pathname === "/direct.mp4") {
      // Origin ignores Range; the existing dFile route must emulate 206.
      res.writeHead(200, {"Content-Type":"application/octet-stream","Content-Length":media.length});
      return res.end(media);
    }
    if (u.pathname === "/chunk.woff2") {
      if (req.headers.range === "bytes=0-3") {
        res.writeHead(206, {"Content-Type":"font/woff2","Content-Range":"bytes 0-3/8","Content-Length":4,"Accept-Ranges":"bytes"});
        return res.end(media.subarray(0,4));
      }
      res.writeHead(200, {"Content-Type":"font/woff2","Content-Length":media.length});
      return res.end(media);
    }
    res.writeHead(404); res.end();
  });
  t.after(() => close(origin));

  // Use the full existing Express router, masker and streaming implementation.
  const stream = await listen(app);
  t.after(() => close(stream));

  const old = Object.fromEntries(["SOURCE_MAPPING_API_URL","SOURCE_MAPPING_REFRESH_MS","PUBLIC_BASE_URL","RESOLVER_URL"].map(k => [k,process.env[k]]));
  process.env.SOURCE_MAPPING_API_URL=base(origin)+"/mapping";
  process.env.SOURCE_MAPPING_REFRESH_MS="0";
  process.env.PUBLIC_BASE_URL=base(stream);
  process.env.RESOLVER_URL=base(origin)+"/resolver";
  t.after(() => { for (const [k,v] of Object.entries(old)) if (v===undefined) delete process.env[k]; else process.env[k]=v; });

  const mappings=await refreshSourceMapping();
  const resolved=await fetch(base(stream)+"/video/MV-994",{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({FSV:[1]})
  });
  assert.equal(resolved.status,200);
  const payload=await resolved.json();
  assert.deepEqual(receivedFsv,[1]);
  assert.equal(payload.success,true);
  assert.equal(payload.sourceId,2);
  assert.equal(payload.srcType,"hls");
  assert.ok(new URL(payload.url).pathname.startsWith("/api/manifest/"));

  const master=await fetch(payload.url,{headers:{"User-Agent":"FixtureBrowser"}});
  assert.equal(master.status,200);
  assert.match(master.headers.get("content-type"),/application\/vnd\.apple\.mpegurl/);
  const qualityUrl=(await master.text()).split("\n").find(x=>x.startsWith("http"));
  assert.equal(originalManifestPath(qualityUrl,mappings),base(origin)+"/quality.txt?test=1");
  const quality=await fetch(qualityUrl,{headers:{"User-Agent":"FixtureBrowser"}});
  assert.equal(quality.status,200);
  assert.match(quality.headers.get("content-type"),/application\/vnd\.apple\.mpegurl/);
  const chunkUrl=(await quality.text()).split("\n").find(x=>x.startsWith("http"));
  assert.equal(originalMediaPath(chunkUrl,mappings),base(origin)+"/chunk.woff2?test=1");

  const response=await fetch(chunkUrl);
  assert.equal(response.status,200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),media);
  const partial=await fetch(chunkUrl,{headers:{Range:"bytes=0-3"}});
  assert.equal(partial.status,206);
  assert.equal(partial.headers.get("content-range"),"bytes 0-3/8");
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()),media.subarray(0,4));
  assert.deepEqual(seen.map(x=>x.path),["/master.jpg","/quality.txt","/chunk.woff2","/chunk.woff2"]);
  assert.ok(seen.every(x=>x.header==="fixture-only"&&x.query==="?test=1"));
  assert.equal(seen.at(-1).range,"bytes=0-3");

  const standard=await fetch(makeMaskedUrl(base(origin)+"/standard.m3u8","master",mappings));
  assert.equal(standard.status,200);
  const invalid=await fetch(makeMaskedUrl(base(origin)+"/invalid.m3u8","master",mappings));
  assert.equal(invalid.status,415);

  const dash=await fetch(makeMaskedUrl(base(origin)+"/manifest.mpd","mpd",mappings));
  assert.equal(dash.status,200);
  assert.match(dash.headers.get("content-type"),/application\/dash\+xml/);
  assert.match(await dash.text(),/\/play\/init.mp4\/iDen-test\/seg/);

  const direct=await fetch(segmentUrl(base(origin)+"/direct.mp4","dFile",mappings),{headers:{Range:"bytes=1-3"}});
  assert.equal(direct.status,206);
  assert.equal(direct.headers.get("content-range"),"bytes 1-3/8");
  assert.equal(direct.headers.get("content-type"),"video/mp4");
  assert.deepEqual(Buffer.from(await direct.arrayBuffer()),media.subarray(1,4));
});
