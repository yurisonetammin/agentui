// Entry point of the right QA engine (registered as the Prime Agent binary; version 0.8.x selects the TypeScript adapter).
process.env.QA_ENGINE_LANE = 'right'
const { main } = await import('./qa-engine.js')
main()
