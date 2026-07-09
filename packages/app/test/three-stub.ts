// Minimal THREE stub for the headless boot test (Appendix B pattern).
// Just enough surface for wave-view; no GL, no math.

class Node {
  children: Node[] = [];
  visible = true;
  position = { x: 0, y: 0, z: 0 };
  scale = { x: 1, y: 1, z: 1 };
  geometry?: BufferGeometry;
  material?: LineBasicMaterial;
  add(o: Node) {
    this.children.push(o);
    return this;
  }
  remove(o: Node) {
    const i = this.children.indexOf(o);
    if (i >= 0) this.children.splice(i, 1);
    return this;
  }
  traverse(fn: (o: Node) => void) {
    fn(this);
    for (const c of this.children) c.traverse(fn);
  }
}

export class Scene extends Node {}
export class Group extends Node {}

export class WebGLRenderer {
  domElement: HTMLCanvasElement;
  constructor(_opts?: unknown) {
    this.domElement = document.createElement('canvas');
  }
  setClearColor(_c: number, _a?: number) {}
  setPixelRatio(_r: number) {}
  setSize(_w: number, _h: number, _updateStyle?: boolean) {}
  render(_scene: Scene, _camera: OrthographicCamera) {}
}

export class OrthographicCamera {
  constructor(
    public left = 0,
    public right = 1,
    public top = 0,
    public bottom = -1,
    public near = -10,
    public far = 10,
  ) {}
  updateProjectionMatrix() {}
}

export class BufferGeometry {
  attributes: Record<string, unknown> = {};
  setAttribute(name: string, attr: unknown) {
    this.attributes[name] = attr;
    return this;
  }
  dispose() {}
}

export class Float32BufferAttribute {
  constructor(
    public array: number[],
    public itemSize: number,
  ) {}
}

export class LineBasicMaterial {
  constructor(public params?: unknown) {}
  dispose() {}
}

export class LineSegments extends Node {
  constructor(geometry?: BufferGeometry, material?: LineBasicMaterial) {
    super();
    this.geometry = geometry;
    this.material = material;
  }
}
