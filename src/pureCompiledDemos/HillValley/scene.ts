import type { Engine, Scene } from "@babylonjs/core/pure";
import type { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import { LoadSceneAsync, RegisterBabylonFileLoader, SceneLoaderFlags } from "@babylonjs/core/pure";

RegisterBabylonFileLoader();

export async function createHillValleyScene(engine: Engine): Promise<Scene> {
    SceneLoaderFlags.ForceFullSceneLoadingForIncremental = true;
    const scene = await LoadSceneAsync("/Scenes/hillvalley/HillValley.incremental.babylon", engine);
    scene.collisionsEnabled = false;
    scene.lightsEnabled = false;
    if (scene.activeCamera) {
        (scene.activeCamera as FreeCamera).applyGravity = true;
    }
    return scene;
}
