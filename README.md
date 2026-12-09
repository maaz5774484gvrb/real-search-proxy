# Real Search — Dedicated Proxy Server

Ye woh dedicated server hai jo Muse wali app ke andar nahi ban sakta tha.
Iska kaam: **search, thumbnails aur media ko apne server se la kar user ko
bhejna**, taake jahan source sites ISP se block hon, wahan bhi app chal sake.

Koi dependency nahi — sirf Node.js 18+ chahiye.

## Local test (pehle hi verify ho chuka hai)

```
node server.js
# dusre terminal mein:
curl http://localhost:8080/health
curl "http://localhost:8080/api/search?q=beach&site=all"
```

Verified results:
- Search (beach, all sites): totalCount 10066, 60 results — EPorner 10, RedTube 20, Pornhub 30, failedSources []
- Thumb proxy: HTTP 200, image/jpeg
- Media proxy: Range request par HTTP 206 (partial streaming kaam karta hai)
- Allowlist se bahar ka host: HTTP 403

## Endpoints

| Route | Kaam |
|---|---|
| `GET /health` | Server zinda hai ya nahi |
| `GET /api/search?q=<query>&site=all\|eporner\|pornhub\|redtube&page=1` | Teeno sites ki API ko server-side call karke merged JSON. Har result mein real title, url, **embedUrl**, duration, views, rating, aur isi server se proxied thumbnail |
| `GET /api/thumb?url=<image url>` | Thumbnail proxy |
| `GET /proxy?url=<media url>` | Generic streaming proxy (Range supported). Sirf allowlisted hosts: eporner.com, redtube.com, rdtcdn.com, pornhub.com, phncdn.com (+ unke subdomains). `ALLOW_HOSTS` env se badal sakte ho |
| `GET /watch?embed=<embed url>&title=<title>` | Official embed player wali watch page |

## Deploy — Render (free, sab se asan)

1. Is folder ko apne GitHub account par ek repo bana kar push karo
   (ya Render par "Public Git repository" mein apni repo ka link do).
2. Render.com → **New → Web Service** → apni repo select karo.
   `render.yaml` is folder mein maujood hai, Render settings khud utha lega.
   Build command khali hai, start command: `node server.js`
3. Deploy ke baad tumhe ek URL milega, jaise
   `https://real-search-proxy.onrender.com`
4. Check karo: `<tumhara-url>/health` par `{"ok":true}` aana chahiye.

Railway / Fly.io / koi bhi VPS bhi chalega — `Dockerfile` maujood hai:
`docker build -t real-search-proxy . && docker run -p 8080:8080 real-search-proxy`

## Zaroori imandari wali batein

- Ye server **search, thumbnails aur media proxy** hai. Video ka asal embed
  player phir bhi source site (EPorner/Pornhub/RedTube) ka hi hota hai.
  `/proxy` Range streaming ke saath media pipe kar sakta hai, lekin kuch
  sites ki stream links token/IP ke saath bandhi hoti hain — jahan woh
  token check lagega, wahan seedha stream proxy bhi ruk sakta hai. Ye
  server us check ko bypass karne ka dawa **nahi** karta.
- Proxy ko open internet par lagao to woh tumhara hi bandwidth khata hai.
  Allowlist isi liye rakhi hai ke har koi ise general proxy ki tarah
  istemal na kar sake. Allowlist kabhi `*` mat karna.
- Adult content hai — jahan deploy karo, wahan ke qanoon aur hosting
  provider ki Terms ka khayal rakho. Kuch free hosts adult content allow
  nahi karte; provider ki policy pehle check kar lena.
- User ki searches server par store nahi hoti — code mein koi logging /
  database nahi hai, sirf request process hoti hai.
