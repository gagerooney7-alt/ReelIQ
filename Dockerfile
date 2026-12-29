FROM node:22-slim AS web
WORKDIR /web
COPY web/package*.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM python:3.13-slim
# rapidocr pulls in the desktop OpenCV build, which needs these.
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 && rm -rf /var/lib/apt/lists/*
WORKDIR /app/backend
COPY backend/ ./
RUN pip install --no-cache-dir -e .
COPY --from=web /web/dist /app/web/dist
EXPOSE 8000
CMD ["uvicorn", "reeliq.api:app", "--host", "0.0.0.0", "--port", "8000"]
