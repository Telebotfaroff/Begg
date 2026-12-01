FROM node:22-bookworm-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY requirements-wzgram.txt ./
RUN pip3 install --break-system-packages --no-cache-dir -r requirements-wzgram.txt
COPY . .
RUN mkdir -p /var/tmp/begg-watchporn
CMD ["npm","start"]
