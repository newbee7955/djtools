// Provision on the administrator's machine. Read the password from stdin, never from argv.
import { writeFile, rename, lstat } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { makeOperator, readOperators } from './admin-management.ts'
const [file,name,role]=process.argv.slice(2)
if(!file||!name||!['reader','manager'].includes(role)||process.stdin.isTTY)throw Error('Pipe a password via stdin: node src/make-admin.ts FILE NAME reader|manager')
let password=''
for await(const chunk of process.stdin){password+=chunk;if(password.length>260)throw Error('Password too long')}
const op=await makeOperator(name,role as 'reader'|'manager',password.replace(/\r?\n$/,''));password=''
let users:ReturnType<typeof readOperators>=[]
try{const s=await lstat(file);if(!s.isFile()||s.isSymbolicLink())throw Error('Invalid file');users=readOperators(file)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
const temp=file+'.'+randomBytes(6).toString('hex')
await writeFile(temp,JSON.stringify([...users.filter(u=>u.name!==name),op],null,2)+'\n',{flag:'wx',mode:0o600})
await rename(temp,file)
console.log('Operator saved. Restart the admin process to load the new settings.')
