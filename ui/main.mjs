import { mountApp } from './app.mjs';

mountApp({persist:true,authEnabled:document.querySelector('meta[name=cc-auth-enabled]')?.content==='true'});
