FROM node:18-alpine AS production

WORKDIR /app

# Copy package files and install dependencies
COPY package*.json ./
RUN apk add --no-cache python3 make g++
RUN npm ci

# Copy the rest of the application source code
COPY . .

# Expose the API port
EXPOSE 8080

# Run the API server
CMD ["npm", "start"]
