import {randomInt} from 'node:crypto'
import {pathToFileURL} from 'node:url'

const alphabet='ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export function generateInvite():string {
 return Array.from({length:8},()=>alphabet[randomInt(alphabet.length)]).join('')
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)console.log(generateInvite())
