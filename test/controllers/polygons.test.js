const test = require('ava');
const {
  MAX_POLYGON_LIMIT,
  parseCommonPolygonParams,
  buildFirePerimetersQuery,
  buildHmsSmokeQuery,
  rowsToFeatureCollection,
  createHmsSmokeHandler,
} = require('../../controllers/data/polygons');

test('parseCommonPolygonParams clamps bounds, swaps inverted lat/dates, and detects antimeridian', (t) => {
  const params = parseCommonPolygonParams({
    lat1: '49.5',
    lat2: '32.0',
    lon1: '170.0',
    lon2: '-140.0',
    dt1: '2024-08-10T00:00:00Z',
    dt2: '2024-08-01T00:00:00Z',
    limit: '99999',
  });

  t.is(params.lat1, 32.0);
  t.is(params.lat2, 49.5);
  t.is(params.crossesAntimeridian, true);
  t.is(params.dt1.toISOString(), '2024-08-01T00:00:00.000Z');
  t.is(params.dt2.toISOString(), '2024-08-10T00:00:00.000Z');
  t.is(params.limit, MAX_POLYGON_LIMIT);
});

test('buildFirePerimetersQuery defaults to latest snapshot per incident_id and supports minAcres', (t) => {
  const { sqlText, params } = buildFirePerimetersQuery({
    dt1: '2024-07-01T00:00:00Z',
    dt2: '2024-07-31T23:59:59Z',
    lat1: '40',
    lat2: '48',
    lon1: '-125',
    lon2: '-115',
    minAcres: '100',
  });

  t.is(params.mode, 'latest');
  t.is(params.minAcres, 100);
  t.true(sqlText.includes('ROW_NUMBER() OVER (PARTITION BY [incident_id] ORDER BY [time] DESC)'));
  t.true(sqlText.includes('WHERE rn = 1'));
  t.true(sqlText.includes('@minAcres'));
});

test('buildHmsSmokeQuery defaults to UTC end day of dt2 and filters whitelisted densities', (t) => {
  const { sqlText, params } = buildHmsSmokeQuery({
    dt1: '2024-07-20T00:00:00Z',
    dt2: '2024-07-25T18:30:00Z',
    densities: 'Medium,Heavy,InvalidDropAttempt',
  });

  t.is(params.mode, 'day');
  t.is(params.resolvedDay, '2024-07-25');
  t.deepEqual(params.densities, ['Medium', 'Heavy']);
  t.is(params.windowStart.toISOString(), '2024-07-25T00:00:00.000Z');
  t.is(params.windowEnd.toISOString(), '2024-07-26T00:00:00.000Z');
  t.true(sqlText.includes('@density0, @density1'));
});

test('rowsToFeatureCollection builds valid GeoJSON and computes truncated flag', (t) => {
  const rows = [
    {
      incident_id: 'inc-1',
      perimeter_id: 'perim-1',
      incident_name: 'Park Fire',
      time: new Date('2024-07-26T12:00:00Z'),
      discovery_time: new Date('2024-07-24T22:00:00Z'),
      acres: 350000.5,
      incident_type: 'WF',
      state: 'CA',
      source: 'NIFC WFIGS',
      lat: 40.1,
      lon: -121.7,
      total_matched: 2500,
      geometry_geojson: JSON.stringify({
        type: 'Polygon',
        coordinates: [[[-121.8, 40.0], [-121.6, 40.0], [-121.6, 40.2], [-121.8, 40.2], [-121.8, 40.0]]],
      }),
    },
    {
      incident_id: 'inc-corrupt',
      geometry_geojson: '{not-json',
      total_matched: 2500,
    },
  ];

  const fc = rowsToFeatureCollection(rows, 'fire-perimeters', {
    mode: 'latest',
    limit: 2000,
  });

  t.is(fc.type, 'FeatureCollection');
  t.is(fc.features.length, 1);
  t.is(fc.features[0].properties.incident_name, 'Park Fire');
  t.is(fc.features[0].properties.acres, 350000.5);
  t.is(fc.meta.totalMatched, 2500);
  t.is(fc.meta.returned, 1);
  t.is(fc.meta.truncated, true);
});

test('createHmsSmokeHandler short-circuits empty density selection and handles null pool', async (t) => {
  const makeRes = () => ({
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  });

  const emptyHandler = createHmsSmokeHandler(async () => null);
  const resEmpty = makeRes();
  await emptyHandler({ query: { densities: '' } }, resEmpty);
  t.is(resEmpty.statusCode, 200);
  t.deepEqual(resEmpty.body.features, []);

  const resDown = makeRes();
  await emptyHandler({ query: { densities: 'Light' } }, resDown);
  t.is(resDown.statusCode, 503);
});

