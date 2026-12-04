// Run with the path to geonamescache/data/cities500.json extracted from the
// geonamescache 3.0.2 wheel. The derived data is shipped with the plugin.
// Source: https://pypi.org/project/geonamescache/3.0.2/ · GeoNames CC BY 4.0.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const data = fs.readFileSync(process.argv[2])
if (
  createHash('sha256').update(data).digest('hex') !==
  '1523be8c6f083eeee946e1c27a0916474d0f0de4361a15104fcc70218bc4d55e'
) {
  throw Error('Unexpected GeoNames snapshot')
}
const local = new Set(['CN', 'TW', 'HK', 'MO'])
const rows = Object.values(JSON.parse(data))
  .filter((city) => city.population >= 50000 || local.has(city.countrycode))
  .sort((a, b) => b.population - a.population)
  .map((city) => {
    const names = city.alternatenames.filter((n) => /^[\p{Script=Han}]{2,12}$/u.test(n))
    const official = names.find((n) => n.endsWith('市') && names.includes(n.slice(0, -1)))
    const name = local.has(city.countrycode) ? official?.slice(0, -1) || names[0] || city.name : city.name
    return [name, +city.latitude.toFixed(5), +city.longitude.toFixed(5)]
  })
const root = path.resolve(__dirname, '../plugins/time-album')
fs.writeFileSync(
  path.join(root, 'src/lib/places.json'),
  '[\n' + rows.map((row) => JSON.stringify(row)).join(',\n') + '\n]\n'
)
fs.mkdirSync(path.join(root, 'public'), { recursive: true })
fs.writeFileSync(
  path.join(root, 'public/map-notices.txt'),
  [
    'Place names and coordinates: GeoNames https://www.geonames.org/ (CC BY 4.0, https://creativecommons.org/licenses/by/4.0/).',
    'Source snapshot: geonamescache 3.0.2. Filtered and sorted by population, with selected local names and rounded coordinates.',
    'Land: Natural Earth, public domain, via world-atlas. https://www.naturalearthdata.com/',
    'Online tiles: © OpenStreetMap contributors, https://www.openstreetmap.org/copyright',
    'Leaflet',
    fs.readFileSync(path.join(__dirname, '../node_modules/leaflet/LICENSE'), 'utf8').trim()
  ].join('\n') + '\n'
)
console.log('Offline place names:', rows.length)
