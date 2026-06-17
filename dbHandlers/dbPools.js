const sql = require('mssql');
const dbConfig = require('../config/dbConfig');
const Future = require('fluture');
const { SERVER_NAMES } = require('../utility/constants');
const logInit = require('../log-service');
const log = logInit('dbPools');

const makeRetryingPoolPromise = (poolInstance, logName) => {
  let connectionPromise = null;

  const getPool = () => {
    if (poolInstance.connected) {
      return Promise.resolve(poolInstance);
    }
    if (poolInstance.connecting) {
      return connectionPromise;
    }
    log.info(`Attempting to connect to ${logName} pool...`);
    connectionPromise = poolInstance.connect()
      .then((connectedPool) => {
        log.info(`Successfully connected to ${logName} pool.`);
        return connectedPool;
      })
      .catch((error) => {
        log.error(`Failed to connect to ${logName} pool`, { error });
        connectionPromise = null;
        return null;
      });
    return connectionPromise;
  };

  // Start connection attempt eagerly
  getPool();

  return {
    then(onFulfilled, onRejected) {
      return getPool().then(onFulfilled, onRejected);
    },
    catch(onRejected) {
      return getPool().catch(onRejected);
    },
    finally(onFinally) {
      return getPool().finally(onFinally);
    }
  };
};

const rainierReadOnly = makeRetryingPoolPromise(
  new sql.ConnectionPool(dbConfig.dataRetrievalConfig),
  'rainierReadOnly'
);

const rainierReadWrite = makeRetryingPoolPromise(
  new sql.ConnectionPool(dbConfig.userTableConfig),
  'rainierReadWrite'
);

const rossby = makeRetryingPoolPromise(
  new sql.ConnectionPool(dbConfig.rossby),
  'rossby'
);

const pools = {
  // This connects as a user that has no access to user details and can only read.
  dataReadOnlyPool: rainierReadOnly,

  // This connects as a user that has read and write access. Be careful with requests that use this pool
  userReadAndWritePool: rainierReadWrite,

  // MARIANA UNAVAILABLE: Temporarily removed for maintenance.
  // When re-enabling, also update:
  //   - /utility/queryHandler/getPool.js (remove 'mariana' from unavailableServers)
  //   - /utility/router/serverPoolMapper.js (mariana case should work automatically)
  // [SERVER_NAMES.mariana]: new sql.ConnectionPool(dbConfig.mariana).connect(),
  //
  // Rossby
  [SERVER_NAMES.rossby]: rossby,
  [SERVER_NAMES.rainier]: rainierReadOnly,
  rainierReadWrite: rainierReadWrite,
};

module.exports = {
  ...pools,
  // also return Futures of these pool connections
  futures: {
    dataReadOnlyPool: Future.attemptP(() => pools.dataReadOnlyPool),
    userReadAndWritePool: Future.attemptP(() => pools.userReadAndWritePool),
  },
};
