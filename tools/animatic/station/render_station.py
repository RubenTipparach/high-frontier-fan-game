# Render a room exported from Pale-Blue-Dot's station mockup (export.cjs) in Cycles.
# Run: tools/animatic/.cache/venv/bin/python render_station.py ROOM.glb OUT.jpg [shot.json | shots.json#name]
# (sets.sh drives this for an episode: export the rooms, then render each shot.)
# shot.json (optional): {"cam": [x,y,z], "at": [x,y,z], "lens": 24, "px": "closest"|"linear",
#                        "lamps": 1.0, "sun": 1.0, "samples": 96}
# Coordinates are Blender's (z up) after import; without a shot the mockup's own camera is used.
import bpy, sys, json, math, os
from mathutils import Vector

glb, out = sys.argv[-2], sys.argv[-1]
shot = {}
if '.json' in sys.argv[-1]:          # a shot file, or shots.json#name for one entry of a shot list
    f, _, key = sys.argv[-1].partition('#')
    glb, out, shot = sys.argv[-3], sys.argv[-2], json.load(open(f))
    if key: shot = shot[key]
for o in list(bpy.data.objects): bpy.data.objects.remove(o)
bpy.ops.import_scene.gltf(filepath=glb)
sc = bpy.context.scene
sc.render.engine = 'CYCLES'; sc.cycles.device = 'CPU'
sc.cycles.samples = shot.get('samples', 96); sc.cycles.use_denoising = True
sc.render.resolution_x, sc.render.resolution_y = shot.get('w', 1280), shot.get('h', 720)
sc.view_settings.view_transform = 'AgX'; sc.view_settings.look = 'AgX - Base Contrast'
sc.view_settings.exposure = shot.get('exposure', 0.7)

# world: black space with a sprinkle of stars (the mockup's star points do not render in Cycles)
w = bpy.data.worlds.new('space'); sc.world = w; w.use_nodes = True
nt = w.node_tree; bg = nt.nodes['Background']
vor = nt.nodes.new('ShaderNodeTexVoronoi'); vor.inputs['Scale'].default_value = 420
ramp = nt.nodes.new('ShaderNodeValToRGB'); ramp.color_ramp.elements[0].position = 0.0; ramp.color_ramp.elements[1].position = 0.06
ramp.color_ramp.elements[0].color = (1, 1, 1, 1); ramp.color_ramp.elements[1].color = (0, 0, 0, 1)
tc = nt.nodes.new('ShaderNodeTexCoord')
nt.links.new(tc.outputs['Generated'], vor.inputs['Vector']); nt.links.new(vor.outputs['Distance'], ramp.inputs['Fac'])
nt.links.new(ramp.outputs['Color'], bg.inputs['Color']); bg.inputs['Strength'].default_value = 0.6

# materials: the mockup's unlit lamp faces become real emitters, so they light the room;
# its 64 px tiles keep their pixels ("closest") or are smoothed ("linear")
interp = 'Closest' if shot.get('px', 'closest') == 'closest' else 'Linear'
for m in bpy.data.materials:
    if not m.node_tree: continue
    nodes, links = m.node_tree.nodes, m.node_tree.links
    for n in nodes:
        if n.type == 'TEX_IMAGE': n.interpolation = interp
    em = next((n for n in nodes if n.type == 'EMISSION'), None)
    if em and any(n.type == 'LIGHT_PATH' for n in nodes):      # glTF unlit -> emission seen by every ray
        outn = next(n for n in nodes if n.type == 'OUTPUT_MATERIAL')
        em.inputs['Strength'].default_value = shot.get('glow', 3.0)
        links.new(em.outputs['Emission'], outn.inputs['Surface'])
# lamps: three.js r128 intensities are not physical; scale them to watts
for o in bpy.data.objects:
    if o.type != 'LIGHT': continue
    L = o.data
    if L.type == 'SUN':
        L.energy = 3.5 * shot.get('sun', 1.0); L.angle = math.radians(0.6)
    else:
        L.energy *= 5200 * shot.get('lamps', 1.0); L.shadow_soft_size = 0.08
# camera, and the room's own frame: the ring mockup stands rooms on their side (up is
# toward the spin axis), so turn the whole scene until the mockup camera's up is +z, its
# view is +y, and the floor under it is the origin. Shots are written in that frame.
from mathutils import Matrix
cam = bpy.data.objects.get('pbd_cam') or next(o for o in bpy.data.objects if o.type == 'CAMERA')
if cam.parent:
    mw = cam.matrix_world.copy(); cam.parent = None; cam.matrix_world = mw
q = cam.matrix_world.to_quaternion()
up = (q @ Vector((0, 1, 0))).normalized(); fwd = q @ Vector((0, 0, -1))
def snap(v):               # the mockup builds each room in the world's own axes: snap to them
    i = max(range(3), key=lambda k: abs(v[k])); a = Vector((0, 0, 0)); a[i] = 1 if v[i] > 0 else -1; return a
up = snap(up); fwd = fwd - up * fwd.dot(up); fwd = snap(fwd); right = fwd.cross(up)
B = Matrix((right, fwd, up))                       # rows: world -> room axes
T = B.to_4x4() @ Matrix.Translation(-cam.matrix_world.translation)
roots = [o for o in bpy.data.objects if o.parent is None]
for o in roots: o.matrix_world = T @ o.matrix_world
bpy.context.view_layer.update()
hit, loc, *_ = sc.ray_cast(bpy.context.evaluated_depsgraph_get(), Vector((0, 0, 0)), Vector((0, 0, -1)))
lift = -loc.z if hit else 1.6
for o in roots: o.matrix_world = Matrix.Translation((0, 0, lift)) @ o.matrix_world
print('eye height', round(lift, 2))
bpy.context.view_layer.update()
# dress the set: lift out floor furniture where the puppets will stand ([x, y, radius] in room metres)
for x, y, r in shot.get('clear', []):
    for o in [o for o in bpy.data.objects if o.type == 'MESH']:
        bb = [o.matrix_world @ Vector(c) for c in o.bound_box]
        cx = sum(v.x for v in bb) / 8; cy = sum(v.y for v in bb) / 8; top = max(v.z for v in bb)
        if math.hypot(cx - x, cy - y) < r and top < 1.4 and max(v.x for v in bb) - min(v.x for v in bb) < 2 * r:
            bpy.data.objects.remove(o)
sc.camera = cam; cam.data.sensor_fit = 'HORIZONTAL'; cam.data.clip_start = 0.05
def emat(name, color, strength):
    m = bpy.data.materials.new(name); m.use_nodes = True
    b = m.node_tree.nodes['Principled BSDF']; b.inputs['Base Color'].default_value = (*color, 1)
    b.inputs['Emission Color'].default_value = (*color, 1); b.inputs['Emission Strength'].default_value = strength
    return m
def pmat(name, color, rough=0.5, metal=0.0):
    m = bpy.data.materials.new(name); m.use_nodes = True
    b = m.node_tree.nodes['Principled BSDF']; b.inputs['Base Color'].default_value = (*color, 1)
    b.inputs['Roughness'].default_value = rough; b.inputs['Metallic'].default_value = metal
    return m
def floor_at(x, y):        # the ring floor rises along the room: find it under (x, y)
    hit, loc, *_ = bpy.context.scene.ray_cast(bpy.context.evaluated_depsgraph_get(), Vector((x, y, 1.2)), Vector((0, 0, -1)))
    return loc.z if hit else 0.0
def festive(f):
    # tinsel swags with string lights along the walls, and trees ({walls:[y..], x:[x0,x1], z, trees:[[x,y]]})
    tinsel = pmat('tinsel', (0.95, 0.72, 0.2), 0.25, 1.0)
    cols = [(1, 0.15, 0.1), (0.2, 1, 0.3), (1, 0.8, 0.15), (0.25, 0.45, 1)]
    bulbs = [emat(f'bulb{k}', c, 12) for k, c in enumerate(cols)]
    x0, x1 = f['x']; z = f.get('z', 2.2); swag = f.get('swag', 1.6); n = max(1, round((x1 - x0) / swag))
    for wy in f['walls']:
        cu = bpy.data.curves.new('garland', 'CURVE'); cu.dimensions = '3D'; cu.bevel_depth = 0.035; cu.bevel_resolution = 3
        sp = cu.splines.new('POLY'); pts = []
        for i in range(n * 10 + 1):
            u = i / 10; x = x0 + (x1 - x0) * u / n
            pts.append((x, wy, z - 0.28 * math.sin(math.pi * (u % 1))))
        sp.points.add(len(pts) - 1)
        for p_, c in zip(sp.points, pts): p_.co = (*c, 1)
        g = bpy.data.objects.new('garland', cu); bpy.context.scene.collection.objects.link(g); g.data.materials.append(tinsel)
        for k, c in enumerate(pts[1::3]):
            bpy.ops.mesh.primitive_uv_sphere_add(radius=0.045, location=(c[0], c[1], c[2] - 0.06))
            bpy.context.object.data.materials.append(bulbs[k % 4])
    green = pmat('tree', (0.06, 0.32, 0.12), 0.6)
    for tx, ty in f.get('trees', []):
        fz = floor_at(tx, ty)
        bpy.ops.mesh.primitive_cylinder_add(radius=0.22, depth=0.3, location=(tx, ty, fz + 0.15))
        bpy.context.object.data.materials.append(pmat('pot', (0.55, 0.12, 0.1), 0.5))
        for r, h, zz in ((0.62, 0.8, 0.65), (0.5, 0.7, 1.05), (0.36, 0.6, 1.4), (0.22, 0.45, 1.72)):
            bpy.ops.mesh.primitive_cone_add(vertices=24, radius1=r, depth=h, location=(tx, ty, fz + zz))
            bpy.context.object.data.materials.append(green)
        bpy.ops.mesh.primitive_ico_sphere_add(radius=0.09, location=(tx, ty, fz + 2.0))
        bpy.context.object.data.materials.append(emat('star', (1, 0.8, 0.25), 25))
        for k in range(14):
            a = k * 2.4; zz = 0.5 + (k / 14) * 1.25; r = 0.6 * (1 - (zz - 0.3) / 1.6) + 0.03
            bpy.ops.mesh.primitive_uv_sphere_add(radius=0.05, location=(tx + r * math.cos(a), ty + r * math.sin(a), fz + zz))
            bpy.context.object.data.materials.append(bulbs[k % 4] if k % 2 else pmat(f'bauble{k}', cols[k % 4], 0.2, 0.6))
        for k, (dx, dy, sz, c) in enumerate(((-0.5, -0.3, 0.32, (0.8, 0.1, 0.12)), (0.45, -0.35, 0.26, (0.15, 0.45, 0.8)), (0.05, -0.6, 0.22, (0.9, 0.75, 0.2)))):
            gz = floor_at(tx + dx, ty + dy) + sz / 2
            bpy.ops.mesh.primitive_cube_add(size=sz, location=(tx + dx, ty + dy, gz))
            bpy.context.object.data.materials.append(pmat(f'gift{k}', c, 0.6))
            bpy.ops.mesh.primitive_cube_add(size=1, location=(tx + dx, ty + dy, gz), scale=(sz * 1.02, sz * 0.18, sz * 1.02))
            bpy.context.object.data.materials.append(pmat(f'ribbon{k}', (0.95, 0.9, 0.85), 0.4))
def ring_axis(y=1.0):
    # fit the floor's circle along x: the spin axis is a line along y at (ax, az), radius R
    xs = [-1.0 + k * 1.0 for k in range(13)]
    pts = [(x, floor_at(x, y)) for x in xs]
    import numpy as np
    A = np.array([[2 * x, 2 * z, 1] for x, z in pts]); b = np.array([x * x + z * z for x, z in pts])
    ax, az, c = np.linalg.lstsq(A, b, rcond=None)[0]
    return ax, az, math.sqrt(c + ax * ax + az * az)
def bend(region):
    # wrap straight floor furniture (built tangent at its middle) onto the curved ring floor:
    # each vertex keeps its height above the floor and its arc length along it
    ax, az, R = ring_axis(); print('ring axis', round(ax, 2), round(az, 2), 'R', round(R, 2))
    x0r, x1r, y0r, y1r = region; xm = (x0r + x1r) / 2
    th0 = math.atan2(xm - ax, az - floor_at(xm, (y0r + y1r) / 2))   # angle of the furniture's middle
    for o in [o for o in bpy.data.objects if o.type == 'MESH']:
        bb = [o.matrix_world @ Vector(c) for c in o.bound_box]
        cx = sum(v.x for v in bb) / 8; cy = sum(v.y for v in bb) / 8
        if not (x0r <= cx <= x1r and y0r <= cy <= y1r) or max(v.z for v in bb) - min(v.z for v in bb) > 2.0 \
                or max(v.x for v in bb) - min(v.x for v in bb) > x1r - x0r + 0.5: continue   # not the hull
        if o.data.users > 1: o.data = o.data.copy()
        if shot.get('debug'): print('bend', o.name, round(cx, 2), round(cy, 2), round(min(v.z for v in bb), 2), round(max(v.z for v in bb), 2), len(o.data.vertices), o.parent.name if o.parent else '')
        mw = o.matrix_world; inv = mw.inverted()
        # the middle's radial frame: t along the floor, n up toward the axis
        t = Vector((math.cos(th0), 0, math.sin(th0))); n = Vector((-math.sin(th0), 0, math.cos(th0)))
        foot = Vector((ax, 0, az)) - n * R            # floor point under the middle (y ignored)
        import bmesh
        bm = bmesh.new(); bm.from_mesh(o.data); bmesh.ops.transform(bm, matrix=mw, verts=bm.verts)
        # a long piece is cut into straight segments (about 1 m, 4 to 6 of them), so it steps
        # along the arc like modular furniture instead of staying a rigid box
        xs = [v.co.x for v in bm.verts]; L = max(xs) - min(xs)
        if L > 1.5:
            nseg = max(4, min(6, round(L)))
            for k in range(1, nseg):
                cut = min(xs) + L * k / nseg
                geom = bm.verts[:] + bm.edges[:] + bm.faces[:]
                bmesh.ops.bisect_plane(bm, geom=geom, plane_co=(cut, 0, 0), plane_no=(1, 0, 0))
        for v in bm.verts:
            w = v.co
            rel = Vector((w.x - foot.x, 0, w.z - foot.z))
            sarc, h = rel.dot(t), rel.dot(n)
            th = th0 + sarc / R; rho = R - h
            v.co = Vector((ax + rho * math.sin(th), w.y, az - rho * math.cos(th)))
        bmesh.ops.transform(bm, matrix=inv, verts=bm.verts); bm.to_mesh(o.data); bm.free()
        o.data.update()
    if shot.get('debug'):
        bpy.context.view_layer.update()
        for x in (1.3, 2.5, 4.0, 5.5, 6.8):
            hit, loc, *_ = bpy.context.scene.ray_cast(bpy.context.evaluated_depsgraph_get(), Vector((x, 0.0, 2.5)), Vector((0, 0, -1)))
            print('counter top at x', x, round(loc.z, 3) if hit else None, 'floor (y 1)', round(floor_at(x, 1.0), 3), 'floor (y -0.6)', round(floor_at(x, -0.6), 3))
if 'bend' in shot:
    bpy.context.view_layer.update()
    if shot.get('debug'):
        for o in bpy.data.objects:
            if o.type != 'MESH': continue
            bb = [o.matrix_world @ Vector(c) for c in o.bound_box]
            xs = [v.x for v in bb]; ys = [v.y for v in bb]; zs = [v.z for v in bb]
            if max(xs) > 3 and min(xs) < 6.5 and min(ys) < 0.6 and max(ys) > -0.6 and min(zs) < 0.2:
                print('near', o.name, [round(min(xs),2), round(max(xs),2)], [round(min(ys),2), round(max(ys),2)], [round(min(zs),2), round(max(zs),2)], len(o.data.vertices))
    for region in shot['bend']: bend(region)
if 'festive' in shot:
    bpy.context.view_layer.update(); festive(shot['festive'])

if 'cam' in shot:
    cam.location = Vector(shot['cam'])
    d = Vector(shot['at']) - cam.location
    cam.rotation_mode = 'QUATERNION'; cam.rotation_quaternion = d.to_track_quat('-Z', 'Y')
if 'lens' in shot: cam.data.lens = shot['lens']
if 'top' in shot:          # a plan view for finding shots: ortho, looking down from just under the ceiling
    x0, y0, x1, y1, zc = shot['top']
    cam.data.type = 'ORTHO'; cam.data.ortho_scale = max(x1 - x0, (y1 - y0) * 16 / 9)
    cam.location = ((x0 + x1) / 2, (y0 + y1) / 2, zc); cam.rotation_mode = 'XYZ'; cam.rotation_euler = (0, 0, 0)
    cam.data.clip_start = 0.01
if 'shift_y' in shot: cam.data.shift_y = shot['shift_y']
print('camera', tuple(round(v, 2) for v in cam.matrix_world.translation), 'lens', round(cam.data.lens, 1))
sc.render.filepath = out; sc.render.image_settings.file_format = 'JPEG'
os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
bpy.ops.render.render(write_still=True); print('rendered', out)
