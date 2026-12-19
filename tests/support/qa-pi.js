// Entry point of the left QA engine (registered as the Pi binary in acceptance runs).
process.env.QA_ENGINE_LANE = 'left'
const { main } = await import('./qa-engine.js')
main()
