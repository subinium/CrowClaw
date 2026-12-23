import './styles.css';

// Root app
import './app.js';

// Shared components (registered via @customElement side effects)
import './components/sidebar.js';
import './components/modal.js';
import './components/toast.js';
import './components/toggle-switch.js';
import './components/step-feed.js';
import './components/empty.js';
import './components/demo-badge.js';
import './components/status-pill.js';
import './components/command-palette.js';
import './components/reasoning-block.js';
import './components/persona-pill.js';
import './components/active-model-badge.js';

// Views. `#agent` bookmarks redirect to `#settings` in app.ts.
import './views/chat-view.js';
import './views/connect-view.js';
import './views/automate-view.js';
import './views/harness-view.js';
import './views/settings-view.js';
import './views/onboarding-view.js';
import './views/design-view.js';
