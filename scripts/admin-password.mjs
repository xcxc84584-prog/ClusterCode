import {hashAdminPassword} from '../modules/iam/admin-password.mjs';
import {readFileSync} from 'node:fs';
// Pipe from a secret-input program; never pass the password as a process argument.
if(process.argv.length!==2||process.stdin.isTTY)throw Error('Supply the password on stdin via a hidden-input secret tool.');
const password=readFileSync(0,'utf8').replace(/\r?\n$/,'');
console.log(await hashAdminPassword(password));
