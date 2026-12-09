import {dataDir} from './config.js';
import {openStore} from './store.js';

process.umask(0o077);
const store = openStore(dataDir);
try {
  console.log(store.pair());
} finally {
  store.close();
}
