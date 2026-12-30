import {readFileSync} from 'node:fs';
import {hashEdgePassword} from '../modules/iam/edge-password.mjs';
if(process.argv.length!==2||process.stdin.isTTY)throw Error('Supply the password via hidden-input stdin. No CLI plaintext argument.');
console.log(await hashEdgePassword(readFileSync(0,'utf8').replace(/\r?\n$/,'')));
