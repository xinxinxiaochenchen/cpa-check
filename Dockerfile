FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=18318
COPY package.json server.mjs cpamp-client.mjs LICENSE ./
COPY public ./public
COPY scripts/check.mjs ./scripts/check.mjs

EXPOSE 18318
HEALTHCHECK --interval=30s --timeout=15s --start-period=10s --retries=3 \
  CMD node -e "const h=process.env.HOST||'0.0.0.0';const host=h==='0.0.0.0'?'127.0.0.1':h==='::'?'[::1]':h.includes(':')?'['+h+']':h;fetch('http://'+host+':'+process.env.PORT+'/api/health',{signal:AbortSignal.timeout(12000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
