import { pathToFileURL } from 'node:url';

export function greet(name = 'zelto') {
  return `hello, ${name}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(greet());
}
