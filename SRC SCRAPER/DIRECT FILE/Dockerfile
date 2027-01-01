FROM python:3.11-slim

WORKDIR /app

RUN apt-get update && apt-get install -y \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

# Render-এর দেওয়া PORT ব্যবহার করবে
EXPOSE $PORT

# CMD তে ডায়নামিক পোর্ট
CMD uvicorn app:app --host 0.0.0.0 --port $PORT