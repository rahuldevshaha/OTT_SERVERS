from fastapi import FastAPI, Request, Query
from fastapi.responses import StreamingResponse, HTMLResponse
import httpx
import asyncio
import subprocess
import re

app = FastAPI()

FILE_URL = "https://speedtest.velocity.net.bd/movies/bengali/2025/Taandob%20(2025)%20-%20720p%20WEBRip.mp4"

async def check_range_support(url):
    """চেক করে সোর্সে HTTP Range সাপোর্ট করে কিনা"""
    async with httpx.AsyncClient() as client:
        try:
            resp = await client.head(url)
            return 'accept-ranges' in resp.headers and resp.headers['accept-ranges'] == 'bytes'
        except:
            return False

async def stream_with_range(url, start=0, end=None):
    """HTTP Range Method - ০% CPU"""
    headers = {}
    if end:
        headers["Range"] = f"bytes={start}-{end}"
    elif start > 0:
        headers["Range"] = f"bytes={start}-"
    
    async with httpx.AsyncClient(timeout=300.0) as client:
        async with client.stream("GET", url, headers=headers) as resp:
            async for chunk in resp.aiter_bytes(chunk_size=1024*1024):
                yield chunk

async def stream_with_ffmpeg(url, start_sec=0):
    """FFmpeg Method - সিপিইউ ৫-১০%"""
    cmd = [
        'ffmpeg',
        '-ss', str(start_sec),
        '-i', url,
        '-c', 'copy',
        '-f', 'mp4',
        '-movflags', 'frag_keyframe+empty_moov',
        'pipe:1'
    ]
    process = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE
    )
    while True:
        chunk = await process.stdout.read(1024*1024)
        if not chunk:
            break
        yield chunk

def parse_range(range_header):
    """Range হেডার পার্স করে start, end বের করে"""
    match = re.match(r'bytes=(\d+)-(\d*)', range_header)
    if match:
        start = int(match.group(1))
        end = int(match.group(2)) if match.group(2) else None
        return start, end
    return 0, None

@app.get("/")
async def player():
    """HTML প্লেয়ার"""
    html_content = """
    <!DOCTYPE html>
    <html>
    <head>
        <title>Dynamic Stream Demo</title>
        <style>
            * { margin: 0; padding: 0; box-sizing: border-box; }
            body {
                background: #0d1117;
                color: #fff;
                display: flex;
                justify-content: center;
                align-items: center;
                min-height: 100vh;
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            }
            .container { max-width: 900px; width: 100%; padding: 20px; }
            h2 { color: #58a6ff; margin-bottom: 15px; }
            video { 
                width: 100%; 
                border-radius: 12px; 
                background: #000;
                box-shadow: 0 8px 32px rgba(0,0,0,0.8);
            }
            .info { 
                color: #8b949e; 
                font-size: 14px; 
                margin-top: 15px;
                display: flex;
                gap: 20px;
                flex-wrap: wrap;
            }
            .badge {
                display: inline-block;
                padding: 4px 12px;
                border-radius: 20px;
                font-size: 12px;
                font-weight: 600;
            }
            .badge-green { background: #238636; color: #fff; }
            .badge-blue { background: #1f6feb; color: #fff; }
            .badge-orange { background: #d29922; color: #fff; }
        </style>
    </head>
    <body>
        <div class="container">
            <h2>🎬 Taandob (2025) - Dynamic Stream</h2>
            <video id="player" controls autoplay style="width:100%;border-radius:12px;">
                <source src="/stream" type="video/mp4">
            </video>
            <div class="info">
                <span>⚡ <span class="badge badge-green">Auto-Detect</span></span>
                <span>📡 HTTP Range → 0% CPU</span>
                <span>🎞️ FFmpeg → 5-10% CPU</span>
                <span id="method" style="color:#58a6ff;">🔍 Detecting...</span>
            </div>
        </div>
        <script>
            const video = document.getElementById('player');
            const methodDisplay = document.getElementById('method');
            
            // চেক করে কোন মেথড ব্যবহার হচ্ছে
            video.addEventListener('loadedmetadata', async function() {
                try {
                    const resp = await fetch('/method');
                    const data = await resp.json();
                    methodDisplay.textContent = '✅ Using: ' + data.method;
                } catch(e) {
                    methodDisplay.textContent = '✅ Streaming...';
                }
            });
        </script>
    </body>
    </html>
    """
    return HTMLResponse(content=html_content)

@app.get("/stream")
async def dynamic_stream(request: Request):
    """ডায়নামিক স্ট্রিম - অটো মেথড সিলেক্ট"""
    
    # ১. সোর্স চেক করি
    range_supported = await check_range_support(FILE_URL)
    
    # ২. রেঞ্জ হেডার চেক করি
    range_header = request.headers.get("range")
    
    if range_supported and range_header:
        # HTTP Range Method
        start, end = parse_range(range_header)
        return StreamingResponse(
            stream_with_range(FILE_URL, start, end),
            status_code=206,
            media_type="video/mp4",
            headers={
                "Accept-Ranges": "bytes",
                "Cache-Control": "no-cache"
            }
        )
    
    elif range_supported:
        # পুরো ফাইল, কিন্তু Range সাপোর্টেড
        return StreamingResponse(
            stream_with_range(FILE_URL),
            media_type="video/mp4",
            headers={
                "Accept-Ranges": "bytes",
                "Cache-Control": "no-cache"
            }
        )
    
    else:
        # FFmpeg Method - Range সাপোর্ট নেই
        start_sec = 0
        if range_header:
            # রেঞ্জ থেকে সেকেন্ড বের করি (আনুমানিক)
            start, _ = parse_range(range_header)
            start_sec = start // (1024*1024)  # 1MB ≈ 1 সেকেন্ড
        
        return StreamingResponse(
            stream_with_ffmpeg(FILE_URL, start_sec),
            media_type="video/mp4",
            headers={
                "Cache-Control": "no-cache"
            }
        )

@app.get("/method")
async def get_method():
    """কোন মেথড ব্যবহার হচ্ছে দেখায়"""
    range_supported = await check_range_support(FILE_URL)
    return {
        "method": "HTTP Range" if range_supported else "FFmpeg",
        "range_supported": range_supported
    }

if __name__ == "__main__":
    import uvicorn
    print("\n" + "="*50)
    print("🚀 Dynamic Stream Demo")
    print("="*50)
    print("📍 http://localhost:8000")
    print("📁 File: Taandob (2025) - 720p WEBRip")
    print("⚡ Auto-detects best streaming method")
    print("="*50 + "\n")
    uvicorn.run(app, host="0.0.0.0", port=8000)