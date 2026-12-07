const sql = require('mssql');
const pools = require('../../dbHandlers/dbPools');
const initializeLogger = require('../../log-service');

const moduleLogger = initializeLogger('controllers/data/polygons');

const MAX_POLYGON_LIMIT = 2000;
const DEFAULT_POLYGON_LIMIT = 2000;
const VALID_SMOKE_DENSITIES = ['Light', 'Medium', 'Heavy'];

const parseFiniteNumber = (val, fallback) => {
  if (val === undefined || val === null || val === '') {
    return fallback;
  }
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
};

const parseValidDate = (val, fallback) => {
  if (!val) {
    return fallback;
  }
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
};

const clamp = (val, min, max) => Math.min(Math.max(val, min), max);

/**
 * Normalize spatial/temporal query parameters shared by polygon overlay endpoints.
 */
const parseCommonPolygonParams = (query = {}) => {
  let lat1 = clamp(parseFiniteNumber(query.lat1, -90), -90, 90);
  let lat2 = clamp(parseFiniteNumber(query.lat2, 90), -90, 90);
  if (lat1 > lat2) {
    [lat1, lat2] = [lat2, lat1];
  }

  const lon1 = clamp(parseFiniteNumber(query.lon1, -180), -180, 180);
  const lon2 = clamp(parseFiniteNumber(query.lon2, 180), -180, 180);
  const crossesAntimeridian = lon1 > lon2;

  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  let dt1 = parseValidDate(query.dt1, sevenDaysAgo);
  let dt2 = parseValidDate(query.dt2, now);
  if (dt1.getTime() > dt2.getTime()) {
    [dt1, dt2] = [dt2, dt1];
  }

  const rawLimit = parseInt(query.limit, 10);
  const limit = Number.isFinite(rawLimit)
    ? clamp(rawLimit, 1, MAX_POLYGON_LIMIT)
    : DEFAULT_POLYGON_LIMIT;

  return {
    lat1,
    lat2,
    lon1,
    lon2,
    crossesAntimeridian,
    dt1,
    dt2,
    limit,
  };
};

const buildLonFilterClause = (crossesAntimeridian) => {
  if (crossesAntimeridian) {
    return '(([min_lon] <= 180 AND [max_lon] >= @lon1) OR ([min_lon] <= @lon2 AND [max_lon] >= -180))';
  }
  return '([min_lon] <= @lon2 AND [max_lon] >= @lon1)';
};

/**
 * Build parameterized SQL statement and bound inputs for dbo.tblFire_Perimeters.
 */
const buildFirePerimetersQuery = (query = {}) => {
  const common = parseCommonPolygonParams(query);
  const mode = query.mode === 'all' ? 'all' : 'latest';
  const minAcresRaw = parseFiniteNumber(query.minAcres, null);
  const minAcres =
    minAcresRaw !== null && minAcresRaw >= 0 ? minAcresRaw : null;

  const lonClause = buildLonFilterClause(common.crossesAntimeridian);
  const acresClause = minAcres !== null ? 'AND ISNULL([acres], 0) >= @minAcres' : '';

  let sqlText;
  if (mode === 'latest') {
    sqlText = `
      IF OBJECT_ID('dbo.tblFire_Perimeters', 'U') IS NOT NULL
      BEGIN
        WITH RankedPerimeters AS (
          SELECT
            [time],
            [lat],
            [lon],
            [incident_id],
            [perimeter_id],
            [incident_name],
            [discovery_time],
            [acres],
            [incident_type],
            [state],
            [source],
            [vertex_count],
            [geometry_geojson],
            ROW_NUMBER() OVER (PARTITION BY [incident_id] ORDER BY [time] DESC) AS rn
          FROM dbo.tblFire_Perimeters
          WHERE [time] >= @dt1 AND [time] <= @dt2
            AND [min_lat] <= @lat2 AND [max_lat] >= @lat1
            AND ${lonClause}
            ${acresClause}
        )
        SELECT TOP (@limit)
          [time],
          [lat],
          [lon],
          [incident_id],
          [perimeter_id],
          [incident_name],
          [discovery_time],
          [acres],
          [incident_type],
          [state],
          [source],
          [vertex_count],
          [geometry_geojson],
          COUNT(*) OVER() AS [total_matched]
        FROM RankedPerimeters
        WHERE rn = 1
        ORDER BY ISNULL([acres], 0) DESC, [time] DESC;
      END
    `;
  } else {
    sqlText = `
      IF OBJECT_ID('dbo.tblFire_Perimeters', 'U') IS NOT NULL
      BEGIN
        SELECT TOP (@limit)
          [time],
          [lat],
          [lon],
          [incident_id],
          [perimeter_id],
          [incident_name],
          [discovery_time],
          [acres],
          [incident_type],
          [state],
          [source],
          [vertex_count],
          [geometry_geojson],
          COUNT(*) OVER() AS [total_matched]
        FROM dbo.tblFire_Perimeters
        WHERE [time] >= @dt1 AND [time] <= @dt2
          AND [min_lat] <= @lat2 AND [max_lat] >= @lat1
          AND ${lonClause}
          ${acresClause}
        ORDER BY ISNULL([acres], 0) DESC, [time] DESC;
      END
    `;
  }

  return {
    sqlText,
    params: {
      ...common,
      mode,
      minAcres,
    },
  };
};

/**
 * Build parameterized SQL statement and bound inputs for dbo.tblHMS_Smoke_Plumes.
 */
const buildHmsSmokeQuery = (query = {}) => {
  const common = parseCommonPolygonParams(query);
  const mode = query.mode === 'all' ? 'all' : 'day';

  let windowStart = common.dt1;
  let windowEnd = common.dt2;
  let resolvedDay = null;

  if (mode === 'day') {
    const dayStr =
      typeof query.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(query.day.trim())
        ? query.day.trim()
        : common.dt2.toISOString().slice(0, 10);
    resolvedDay = dayStr;
    windowStart = new Date(`${dayStr}T00:00:00.000Z`);
    windowEnd = new Date(windowStart.getTime() + 24 * 60 * 60 * 1000);
  }

  let densities = VALID_SMOKE_DENSITIES.slice();
  if (typeof query.densities === 'string') {
    const requested = query.densities
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const matched = VALID_SMOKE_DENSITIES.filter((d) =>
      requested.includes(d.toLowerCase()),
    );
    densities = matched;
  }

  const lonClause = buildLonFilterClause(common.crossesAntimeridian);
  const timeUpperOp = mode === 'day' ? '<' : '<=';
  const densityPlaceholders = densities
    .map((_, idx) => `@density${idx}`)
    .join(', ');
  const densityClause =
    densities.length > 0 ? `AND [density] IN (${densityPlaceholders})` : 'AND 1 = 0';

  const sqlText = `
    IF OBJECT_ID('dbo.tblHMS_Smoke_Plumes', 'U') IS NOT NULL
    BEGIN
      SELECT TOP (@limit)
        [time],
        [lat],
        [lon],
        [plume_id],
        [density],
        [satellite],
        [start_time],
        [end_time],
        [vertex_count],
        [geometry_geojson],
        COUNT(*) OVER() AS [total_matched]
      FROM dbo.tblHMS_Smoke_Plumes
      WHERE [time] >= @windowStart AND [time] ${timeUpperOp} @windowEnd
        AND [min_lat] <= @lat2 AND [max_lat] >= @lat1
        AND ${lonClause}
        ${densityClause}
      ORDER BY
        CASE [density]
          WHEN 'Light' THEN 1
          WHEN 'Medium' THEN 2
          WHEN 'Heavy' THEN 3
          ELSE 4
        END ASC,
        [time] ASC;
    END
  `;

  return {
    sqlText,
    params: {
      ...common,
      mode,
      resolvedDay,
      windowStart,
      windowEnd,
      densities,
    },
  };
};

const toIsoOrNull = (val) => {
  if (!val) return null;
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString();
  }
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? String(val) : d.toISOString();
};

/**
 * Convert SQL recordset rows into a GeoJSON FeatureCollection with truncation metadata.
 */
const rowsToFeatureCollection = (rows = [], layer, params = {}) => {
  const safeRows = Array.isArray(rows) ? rows : [];
  const totalMatched =
    safeRows.length > 0 && Number.isFinite(Number(safeRows[0].total_matched))
      ? Number(safeRows[0].total_matched)
      : safeRows.length;

  const features = [];
  for (const row of safeRows) {
    if (!row || !row.geometry_geojson) continue;
    let geometry;
    try {
      geometry =
        typeof row.geometry_geojson === 'string'
          ? JSON.parse(row.geometry_geojson)
          : row.geometry_geojson;
    } catch (_) {
      continue;
    }
    if (!geometry || !geometry.type || !geometry.coordinates) {
      continue;
    }

    const properties =
      layer === 'fire-perimeters'
        ? {
            incident_id: row.incident_id,
            perimeter_id: row.perimeter_id,
            incident_name: row.incident_name || 'Unnamed Incident',
            time: toIsoOrNull(row.time),
            discovery_time: toIsoOrNull(row.discovery_time),
            acres: row.acres !== null && row.acres !== undefined ? Number(row.acres) : null,
            incident_type: row.incident_type || null,
            state: row.state || null,
            source: row.source || null,
            lat: Number(row.lat),
            lon: Number(row.lon),
          }
        : {
            plume_id: row.plume_id,
            density: row.density || 'Light',
            satellite: row.satellite || null,
            time: toIsoOrNull(row.time),
            start_time: toIsoOrNull(row.start_time),
            end_time: toIsoOrNull(row.end_time),
            lat: Number(row.lat),
            lon: Number(row.lon),
          };

    features.push({
      type: 'Feature',
      geometry,
      properties,
    });
  }

  return {
    type: 'FeatureCollection',
    features,
    meta: {
      layer,
      mode: params.mode,
      day: params.resolvedDay || null,
      totalMatched,
      returned: features.length,
      limit: params.limit || DEFAULT_POLYGON_LIMIT,
      truncated: totalMatched > features.length,
    },
  };
};

const createFirePerimetersHandler = (poolProvider = () => pools.dataReadOnlyPool) => {
  return async (req, res) => {
    const log = moduleLogger.setReqId(req.requestId);
    const { sqlText, params } = buildFirePerimetersQuery(req.query);

    const pool = await poolProvider();
    if (!pool) {
      log.error('Database pool unavailable for fire-perimeters query');
      return res.status(503).json({ error: 'Database unavailable' });
    }

    const request = new sql.Request(pool);
    request.input('dt1', sql.DateTime, params.dt1);
    request.input('dt2', sql.DateTime, params.dt2);
    request.input('lat1', sql.Float, params.lat1);
    request.input('lat2', sql.Float, params.lat2);
    request.input('lon1', sql.Float, params.lon1);
    request.input('lon2', sql.Float, params.lon2);
    request.input('limit', sql.Int, params.limit);
    if (params.minAcres !== null) {
      request.input('minAcres', sql.Float, params.minAcres);
    }

    const result = await request.query(sqlText);
    const rows = (result && result.recordset) || [];
    const fc = rowsToFeatureCollection(rows, 'fire-perimeters', params);
    return res.status(200).json(fc);
  };
};

const createHmsSmokeHandler = (poolProvider = () => pools.dataReadOnlyPool) => {
  return async (req, res) => {
    const log = moduleLogger.setReqId(req.requestId);
    const { sqlText, params } = buildHmsSmokeQuery(req.query);

    if (params.densities.length === 0) {
      return res.status(200).json(rowsToFeatureCollection([], 'hms-smoke', params));
    }

    const pool = await poolProvider();
    if (!pool) {
      log.error('Database pool unavailable for hms-smoke query');
      return res.status(503).json({ error: 'Database unavailable' });
    }

    const request = new sql.Request(pool);
    request.input('windowStart', sql.DateTime, params.windowStart);
    request.input('windowEnd', sql.DateTime, params.windowEnd);
    request.input('lat1', sql.Float, params.lat1);
    request.input('lat2', sql.Float, params.lat2);
    request.input('lon1', sql.Float, params.lon1);
    request.input('lon2', sql.Float, params.lon2);
    request.input('limit', sql.Int, params.limit);
    params.densities.forEach((density, idx) => {
      request.input(`density${idx}`, sql.NVarChar(16), density);
    });

    const result = await request.query(sqlText);
    const rows = (result && result.recordset) || [];
    const fc = rowsToFeatureCollection(rows, 'hms-smoke', params);
    return res.status(200).json(fc);
  };
};

module.exports = {
  MAX_POLYGON_LIMIT,
  VALID_SMOKE_DENSITIES,
  parseCommonPolygonParams,
  buildFirePerimetersQuery,
  buildHmsSmokeQuery,
  rowsToFeatureCollection,
  createFirePerimetersHandler,
  createHmsSmokeHandler,
  firePerimeters: createFirePerimetersHandler(),
  hmsSmoke: createHmsSmokeHandler(),
};
