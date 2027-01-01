fetch('http://localhost:8000/api/v1/get-stream-link', {
  method: 'POST',
  headers: {
    'api-key': 'MV-LINK-SCRAPER-SECURE-KEY-2026',
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({ movie_name: "Inception" })
})
.then(res => res.json())
.then(data => console.log(data));