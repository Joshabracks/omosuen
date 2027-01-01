/**
 * Main Menu Scene
 * Provides navigation to all test scenes
 */

const Omosuen = window.Omosuen;

/**
 * Register HTML constructor for main menu
 */
Omosuen.registerHtmlConstructor('mainMenu', (overlay) => {
    return `
        <div class="container screen scan-lines">
            <h1 class="title glow-strong">Omosuen Engine</h1>
            <h2 class="subtitle center">Test Game Menu</h2>
            <div class="margin-top" style="max-height:60vh;overflow-y:auto;padding-right:8px;">
                <button id="btn-message-test" class="menu-button">Message Test Scene</button>
                <button id="btn-viewport-test" class="menu-button">Viewport Test Scene</button>
                <button id="btn-atlas-test" class="menu-button">Atlas Manager Test</button>
                <button id="btn-sprite-test" class="menu-button">Sprite Rendering Test</button>
                <button id="btn-aseprite-test" class="menu-button">Aseprite Import Test</button>
                <button id="btn-aseprite-multi-test" class="menu-button">Aseprite Multi-Source Test</button>
                <button id="btn-aseprite-shared-test" class="menu-button">Aseprite Shared-Data Test</button>
                <button id="btn-cellmap-test" class="menu-button">Cell-Map Rendering Test</button>
                <button id="btn-depth-cues-test" class="menu-button">Depth Cues Test</button>
                <button id="btn-post-process-test" class="menu-button">Post-Process Chain Test</button>
                <button id="btn-channel-pack-test" class="menu-button">Channel Pack Test</button>
                <button id="btn-cell-region-test" class="menu-button">Cell Region Test</button>
                <button id="btn-screen-pick-test" class="menu-button">Screen Pick Test</button>
                <button id="btn-decal-test" class="menu-button">Decal Test</button>
                <button id="btn-particle-test" class="menu-button">Particle Test</button>
                <button id="btn-audio-test" class="menu-button">Audio Test Scene</button>
                <button id="btn-speed-dial-test" class="menu-button">Speed-Dial Test</button>
                <button id="btn-multi-camera-test" class="menu-button">Multi-Camera Test</button>
                <button id="btn-sprite-culling-test" class="menu-button">Sprite Culling Test</button>
                <button id="btn-nexus-stress-test" class="menu-button">Nexus Stress Test</button>
            </div>
            <p class="text center margin-top">
                Press a button to load a test scene
            </p>
        </div>
    `;
});

/**
 * Register UI bindings for menu navigation
 */
Omosuen.registerBinding('loadMessageTest', async (event) => {
    console.log('Loading Message Test scene...');
    await Omosuen.switchScene('message-test');
});

Omosuen.registerBinding('loadViewportTest', async (event) => {
    console.log('Loading Viewport Test scene...');
    await Omosuen.switchScene('viewport-test');
});

Omosuen.registerBinding('loadAtlasTest', async (event) => {
    console.log('Loading Atlas Test scene...');
    await Omosuen.switchScene('atlas-test');
});

Omosuen.registerBinding('loadSpriteTest', async (event) => {
    console.log('Loading Sprite Test scene...');
    await Omosuen.switchScene('sprite-test');
});

Omosuen.registerBinding('loadAsepriteTest', async (event) => {
    console.log('Loading Aseprite Import Test scene...');
    await Omosuen.switchScene('aseprite-test');
});

Omosuen.registerBinding('loadAsepriteMultiTest', async (event) => {
    console.log('Loading Aseprite Multi-Source Test scene...');
    await Omosuen.switchScene('aseprite-multi-test');
});

Omosuen.registerBinding('loadAsepriteSharedTest', async (event) => {
    console.log('Loading Aseprite Shared-Data Test scene...');
    await Omosuen.switchScene('aseprite-shared-test');
});

Omosuen.registerBinding('loadCellmapTest', async (event) => {
    console.log('Loading Cell-Map Test scene...');
    await Omosuen.switchScene('cellmap-test');
});

Omosuen.registerBinding('loadDepthCuesTest', async (event) => {
    console.log('Loading Depth Cues Test scene...');
    await Omosuen.switchScene('depth-cues-test');
});

Omosuen.registerBinding('loadPostProcessTest', async (event) => {
    console.log('Loading Post-Process Chain Test scene...');
    await Omosuen.switchScene('post-process-test');
});

Omosuen.registerBinding('loadChannelPackTest', async (event) => {
    console.log('Loading Channel Pack Test scene...');
    await Omosuen.switchScene('channel-pack-test');
});

Omosuen.registerBinding('loadCellRegionTest', async (event) => {
    console.log('Loading Cell Region Test scene...');
    await Omosuen.switchScene('cell-region-test');
});

Omosuen.registerBinding('loadScreenPickTest', async (event) => {
    console.log('Loading Screen Pick Test scene...');
    await Omosuen.switchScene('screen-pick-test');
});

Omosuen.registerBinding('loadDecalTest', async (event) => {
    console.log('Loading Decal Test scene...');
    await Omosuen.switchScene('decal-test');
});

Omosuen.registerBinding('loadParticleTest', async (event) => {
    console.log('Loading Particle Test scene...');
    await Omosuen.switchScene('particle-test');
});

Omosuen.registerBinding('loadAudioTest', async (event) => {
    console.log('Loading Audio Test scene...');
    await Omosuen.switchScene('audio-test');
});

Omosuen.registerBinding('loadSpeedDialTest', async (event) => {
    console.log('Loading Speed-Dial Test scene...');
    await Omosuen.switchScene('speed-dial-test');
});

Omosuen.registerBinding('loadMultiCameraTest', async (event) => {
    console.log('Loading Multi-Camera Test scene...');
    await Omosuen.switchScene('multi-camera-test');
});

Omosuen.registerBinding('loadSpriteCullingTest', async (event) => {
    console.log('Loading Sprite Culling Test scene...');
    await Omosuen.switchScene('sprite-culling-test');
});

Omosuen.registerBinding('loadNexusStressTest', async (event) => {
    console.log('Loading Nexus Stress Test scene...');
    await Omosuen.switchScene('nexus-stress-test');
});

/**
 * Create and export the main menu scene
 */
export async function createScene() {
    console.log('[Main Menu] Creating scene...');

    // Create root nexus
    const scene = await Omosuen.newComponent('nexus', { name: 'Main Menu' });

    // Create UI overlay
    const ui = await Omosuen.newComponent('ui-overlay', {
        name: 'Main Menu UI',
        htmlConstructorKey: 'mainMenu',
        bindings: [
            {
                selector: '#btn-message-test',
                onActions: ['click'],
                methodKey: 'loadMessageTest'
            },
            {
                selector: '#btn-viewport-test',
                onActions: ['click'],
                methodKey: 'loadViewportTest'
            },
            {
                selector: '#btn-atlas-test',
                onActions: ['click'],
                methodKey: 'loadAtlasTest'
            },
            {
                selector: '#btn-sprite-test',
                onActions: ['click'],
                methodKey: 'loadSpriteTest'
            },
            {
                selector: '#btn-aseprite-test',
                onActions: ['click'],
                methodKey: 'loadAsepriteTest'
            },
            {
                selector: '#btn-aseprite-multi-test',
                onActions: ['click'],
                methodKey: 'loadAsepriteMultiTest'
            },
            {
                selector: '#btn-aseprite-shared-test',
                onActions: ['click'],
                methodKey: 'loadAsepriteSharedTest'
            },
            {
                selector: '#btn-cellmap-test',
                onActions: ['click'],
                methodKey: 'loadCellmapTest'
            },
            {
                selector: '#btn-depth-cues-test',
                onActions: ['click'],
                methodKey: 'loadDepthCuesTest'
            },
            {
                selector: '#btn-post-process-test',
                onActions: ['click'],
                methodKey: 'loadPostProcessTest'
            },
            {
                selector: '#btn-channel-pack-test',
                onActions: ['click'],
                methodKey: 'loadChannelPackTest'
            },
            {
                selector: '#btn-cell-region-test',
                onActions: ['click'],
                methodKey: 'loadCellRegionTest'
            },
            {
                selector: '#btn-screen-pick-test',
                onActions: ['click'],
                methodKey: 'loadScreenPickTest'
            },
            {
                selector: '#btn-decal-test',
                onActions: ['click'],
                methodKey: 'loadDecalTest'
            },
            {
                selector: '#btn-particle-test',
                onActions: ['click'],
                methodKey: 'loadParticleTest'
            },
            {
                selector: '#btn-audio-test',
                onActions: ['click'],
                methodKey: 'loadAudioTest'
            },
            {
                selector: '#btn-speed-dial-test',
                onActions: ['click'],
                methodKey: 'loadSpeedDialTest'
            },
            {
                selector: '#btn-multi-camera-test',
                onActions: ['click'],
                methodKey: 'loadMultiCameraTest'
            },
            {
                selector: '#btn-sprite-culling-test',
                onActions: ['click'],
                methodKey: 'loadSpriteCullingTest'
            },
            {
                selector: '#btn-nexus-stress-test',
                onActions: ['click'],
                methodKey: 'loadNexusStressTest'
            }
        ]
    });

    // Add UI to scene
    scene.addComponent(ui);

    console.log('[Main Menu] Scene created successfully');
    return scene;
}
