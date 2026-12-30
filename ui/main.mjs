import { mountApp } from './app.mjs';

mountApp({authEnabled:document.querySelector('meta[name=cc-auth-enabled]')?.content==='true'});
