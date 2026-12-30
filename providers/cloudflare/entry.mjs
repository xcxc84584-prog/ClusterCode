// Static asset delivery is delegated to the Worker binding; no cloud SDK in business modules.
export async function serveAsset(request,assets){
  const res=await assets.fetch(request);
  if(res.ok&&res.headers.get('content-type')?.includes('text/html')){
    const url=new URL(request.url);
    if(url.pathname==='/'||url.pathname==='/index.html'||['/diagnosis','/diagnosis/','/diagnosis/index.html'].includes(url.pathname)){
      const body=(await res.text()).replace("connect-src 'none'","connect-src 'self'").replace('</head>','<meta name="cc-auth-enabled" content="true">\n</head>');
      const headers=new Headers(res.headers);headers.delete('content-length');headers.delete('etag');headers.delete('content-encoding');headers.delete('last-modified');headers.set('Cache-Control','no-store');
      return new Response(body,{status:res.status,headers});
    }
  }
  return res;
}
