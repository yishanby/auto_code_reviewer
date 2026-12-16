import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './styles.css'
import './dashboard.css'
import './details.css'
import './workspace.css'
import LiveApp from './live/App'

const demo = location.protocol === 'file:' || new URLSearchParams(location.search).get('demo') === '1'
createRoot(document.getElementById('root')!).render(<StrictMode>{demo ? <App /> : <LiveApp />}</StrictMode>)
