// Include the real Electron lifecycle probes in npm test / CI.
// All system-proxy operations use a spy; the registry is never changed.
import './verify_startup_rollback.mjs'
