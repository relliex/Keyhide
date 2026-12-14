import { readFileSync } from 'node:fs'

const metadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
export const projectVersion = metadata.build.extraMetadata.version
export const sourcePackageVersion = metadata.version
