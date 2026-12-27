import { homedir } from 'os';
import { join } from 'path';

/**
 * The API's data directory, `~/.luke`, on its volume: the master key, the local storage root and the
 * backup work directories. `secrets.server.ts` spells the path itself; `masterKey.test.ts` holds the two
 * together.
 */
export const LUKE_DATA_DIR = join(homedir(), '.luke');
