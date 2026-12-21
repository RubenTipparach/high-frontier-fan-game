# Pre-rendered sets for "Secret Santa" (Bernal Family ep. 2; Cycles, CPU).
# The module from episode 1, dressed for Christmas: tinsel, string lights, a tree.
# Run: tools/animatic/.cache/venv/bin/python render_sets.py [jobs] OUTDIR
# jobs: comma list of interior,porthole,exterior,space (default: all)
import bpy, math, sys, os
from mathutils import Vector

OUT = sys.argv[-1]
os.makedirs(OUT, exist_ok=True)
W, H = 1280, 720

def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.render.engine = 'CYCLES'
    sc.cycles.device = 'CPU'
    sc.cycles.samples = 96
    sc.cycles.use_denoising = True
    sc.render.resolution_x, sc.render.resolution_y = W, H
    sc.render.image_settings.file_format = 'JPEG'
    sc.render.image_settings.quality = 84
    sc.view_settings.view_transform = 'AgX'
    sc.view_settings.look = 'AgX - Medium High Contrast'
    return sc

def mat(name, color, rough=0.5, metal=0.0, emit=None, strength=1.0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = (*color, 1)
    b.inputs['Roughness'].default_value = rough
    b.inputs['Metallic'].default_value = metal
    if emit:
        b.inputs['Emission Color'].default_value = (*emit, 1)
        b.inputs['Emission Strength'].default_value = strength
    return m

def panel_mat(name, base, seam, scale=2.0, rough=0.45, coord='Object'):
    # wall / floor plates: a brick texture gives panel seams
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    b = nt.nodes['Principled BSDF']
    br = nt.nodes.new('ShaderNodeTexBrick')
    br.inputs['Color1'].default_value = (*base, 1)
    br.inputs['Color2'].default_value = (*[c * 0.93 for c in base], 1)
    br.inputs['Mortar'].default_value = (*seam, 1)
    br.inputs['Scale'].default_value = scale
    br.inputs['Mortar Size'].default_value = 0.012
    br.offset = 0.0
    tc = nt.nodes.new('ShaderNodeTexCoord')
    nt.links.new(tc.outputs[coord], br.inputs['Vector'])
    nt.links.new(br.outputs['Color'], b.inputs['Base Color'])
    bump = nt.nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value = 0.25
    nt.links.new(br.outputs['Fac'], bump.inputs['Height'])
    nt.links.new(bump.outputs['Normal'], b.inputs['Normal'])
    b.inputs['Roughness'].default_value = rough
    b.inputs['Metallic'].default_value = 0.2
    return m

def starry_world(strength=1.0, dens=0.0012):
    w = bpy.data.worlds.new('space')
    bpy.context.scene.world = w
    w.use_nodes = True
    nt = w.node_tree
    bg = nt.nodes['Background']
    vor = nt.nodes.new('ShaderNodeTexVoronoi')
    vor.inputs['Scale'].default_value = 420
    ramp = nt.nodes.new('ShaderNodeValToRGB')
    ramp.color_ramp.elements[0].position = 0.0
    ramp.color_ramp.elements[0].color = (6, 6, 7, 1)
    ramp.color_ramp.elements[1].position = 0.055
    ramp.color_ramp.elements[1].color = (0.003, 0.005, 0.016, 1)
    nt.links.new(vor.outputs['Distance'], ramp.inputs['Fac'])
    nt.links.new(ramp.outputs['Color'], bg.inputs['Color'])
    bg.inputs['Strength'].default_value = strength
    return w

def neptune(loc, r):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=96, ring_count=48, radius=r, location=loc)
    o = bpy.context.object
    bpy.ops.object.shade_smooth()
    m = bpy.data.materials.new('neptune')
    m.use_nodes = True
    nt = m.node_tree
    b = nt.nodes['Principled BSDF']
    wave = nt.nodes.new('ShaderNodeTexWave')
    wave.wave_type = 'BANDS'
    wave.bands_direction = 'Z'
    wave.inputs['Scale'].default_value = 1.3
    wave.inputs['Distortion'].default_value = 6.0
    wave.inputs['Detail'].default_value = 4.0
    ramp = nt.nodes.new('ShaderNodeValToRGB')
    ramp.color_ramp.elements[0].color = (0.006, 0.03, 0.32, 1)
    ramp.color_ramp.elements[1].color = (0.05, 0.22, 0.75, 1)
    nt.links.new(wave.outputs['Fac'], ramp.inputs['Fac'])
    nt.links.new(ramp.outputs['Color'], b.inputs['Base Color'])
    b.inputs['Roughness'].default_value = 0.6
    b.inputs['Coat Weight'].default_value = 0.3
    o.data.materials.append(m)
    o.rotation_euler = (math.radians(18), 0, math.radians(10))
    return o

def sun(direction=(-1, 0.4, 0.3), strength=4.0, color=(1, 0.97, 0.92)):
    bpy.ops.object.light_add(type='SUN')
    l = bpy.context.object
    l.data.energy = strength
    l.data.color = color
    l.rotation_euler = Vector(direction).to_track_quat('-Z', 'Y').to_euler()
    return l

def camera(loc, target, lens=28):
    bpy.ops.object.camera_add(location=loc)
    c = bpy.context.object
    c.data.lens = lens
    d = Vector(target) - Vector(loc)
    c.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()
    bpy.context.scene.camera = c
    return c

def box(name, loc, size, m):
    bpy.ops.mesh.primitive_cube_add(location=loc)
    o = bpy.context.object
    o.name = name
    o.scale = (size[0] / 2, size[1] / 2, size[2] / 2)
    bpy.ops.object.transform_apply(scale=True)
    o.data.materials.append(m)
    bev = o.modifiers.new('bev', 'BEVEL'); bev.width = 0.02; bev.segments = 2
    return o

def render(name):
    bpy.context.scene.render.filepath = os.path.join(OUT, name + '.jpg')
    bpy.ops.render.render(write_still=True)
    print('rendered', name)

# ---------------------------------------------------------------------------------
# 1. Habitat module interior: curved deck, panelled back wall, a big porthole on the
#    right with Neptune outside, ceiling light strips, the Sunspot Cube on a shelf left.
# ---- the module as a section of the spin ring (method: Pale-Blue-Dot
# docs/mockups/station-interiors.html): one cross-section profile [(r, y)] swept
# round the spin axis, so the floor (outer radius), the ceiling (inner radius)
# and the side walls (planes of constant y, whose edges follow both arcs) share
# one axis. Walls are built from small cells and UV-mapped in metres so the
# plates follow the curve. Pressure-frame collars at each joint are the ribs.
import bmesh
AXZ = 44.0                      # the spin axis runs along y at x = 0, z = AXZ
RO, RI = 44.0, 37.6             # floor and ceiling radius (owner: less curvature than r 26)
RM = (RO + RI) / 2
YB, YF = 5.0, -14.6             # back wall (camera faces it) and front wall (behind the camera)
BEV = 0.7                       # chamfer between floor / ceiling and the walls
TH0, TH1 = math.radians(-34), math.radians(34)
# pressure frames (degrees), set by where they meet the floor, in the gaps between
# the shelf, hatch and porthole
FRAMES = tuple(math.degrees(math.asin(x / RO)) for x in (-13.0, -5.4, 1.4, 9.3, 15.3))
def rpt(r, y, th):              # ring coordinates to scene
    return (r * math.sin(th), y, AXZ - r * math.cos(th))
def sweep_mesh(name, prof, th0, th1, segs, m, closed=False, cells=1):
    # sweep the polyline prof [(r, y)] from th0 to th1 round the axis; each
    # profile edge is split into `cells` so long walls bend smoothly too
    if cells > 1:
        fine = []
        for (r0, y0), (r1, y1) in zip(prof, prof[1:]):
            for c in range(cells):
                u = c / cells; fine.append((r0 + (r1 - r0) * u, y0 + (y1 - y0) * u))
        fine.append(prof[-1]); prof = fine
    me = bpy.data.meshes.new(name); bm = bmesh.new(); rows = []
    for k in range(segs + 1):
        th = th0 + (th1 - th0) * k / segs
        rows.append([bm.verts.new(rpt(r, y, th)) for r, y in prof])
    vacc = [0.0]
    for (r0, y0), (r1, y1) in zip(prof, prof[1:]):
        vacc.append(vacc[-1] + math.hypot(r1 - r0, y1 - y0))
    uv = bm.loops.layers.uv.new('UVMap')
    n = len(prof) if closed else len(prof) - 1
    for k in range(segs):
        for j in range(n):
            j1 = (j + 1) % len(prof)
            f = bm.faces.new((rows[k][j], rows[k + 1][j], rows[k + 1][j1], rows[k][j1]))
            for lp, (kk, jj) in zip(f.loops, ((k, j), (k + 1, j), (k + 1, j1), (k, j1))):
                th = th0 + (th1 - th0) * kk / segs
                lp[uv].uv = (th * RM, vacc[jj] if jj < len(vacc) else vacc[-1])
    bm.normal_update(); bm.to_mesh(me); bm.free()
    o = bpy.data.objects.new(name, me); bpy.context.scene.collection.objects.link(o)
    o.data.materials.append(m); return o
def on_floor(o, x, y, lift):
    # stand an object square to the curved floor at (x, y), its base `lift` above it
    th = math.asin(max(-1, min(1, x / RO))); o.location = rpt(RO - lift, y, th); o.rotation_euler = (0, -th, 0)
def on_wall(o, x, h, y):
    # hang an object on the back wall at height h above the floor, "up" toward the axis
    th = math.asin(max(-1, min(1, x / RO))); o.location = rpt(RO - h, y, th); o.rotation_euler = (0, -th, 0)

def christmas():
    # Tinsel swagged between the pressure frames under the ceiling arc, string
    # lights along it (emissive: they light the room), a tree on the crate.
    tinsel = mat('tinsel', (0.95, 0.72, 0.2), 0.25, 1.0)
    curve = bpy.data.curves.new('garland', 'CURVE'); curve.dimensions = '3D'
    curve.bevel_depth = 0.07; curve.bevel_resolution = 3
    sp = curve.splines.new('POLY'); pts = []
    frames = [math.radians(d) for d in FRAMES]
    for a, b in zip(frames, frames[1:]):
        for k in range(12):
            u = k / 12
            pts.append(rpt(RI + 0.7 + 0.55 * math.sin(math.pi * u), YB - 0.35, a + (b - a) * u))
    pts.append(rpt(RI + 0.7, YB - 0.35, frames[-1]))
    sp.points.add(len(pts) - 1)
    for p_, c in zip(sp.points, pts): p_.co = (*c, 1)
    g = bpy.data.objects.new('garland', curve); bpy.context.scene.collection.objects.link(g)
    g.data.materials.append(tinsel)
    cols = [(1, 0.15, 0.1), (0.2, 1, 0.3), (1, 0.8, 0.15), (0.25, 0.45, 1)]
    for k, c in enumerate(pts[::3]):
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.09, location=(c[0], c[1] - 0.06, c[2] - 0.12))
        bpy.context.object.data.materials.append(mat(f'bulb{k}', cols[k % 4], emit=cols[k % 4], strength=14))
    green = mat('tree', (0.06, 0.32, 0.12), 0.6)
    for r, h, z in ((0.55, 0.8, 1.45), (0.42, 0.7, 1.85), (0.28, 0.55, 2.2)):
        bpy.ops.mesh.primitive_cone_add(vertices=24, radius1=r, depth=h); on_floor(bpy.context.object, 7.0, 3.4, z)
        bpy.context.object.data.materials.append(green)
    bpy.ops.mesh.primitive_ico_sphere_add(radius=0.12); on_floor(bpy.context.object, 7.0, 3.4, 2.55)
    bpy.context.object.data.materials.append(mat('star', (1, 0.85, 0.3), emit=(1, 0.8, 0.25), strength=20))
    for k, (dx, z) in enumerate(((-0.25, 1.4), (0.3, 1.6), (-0.15, 1.95), (0.2, 2.1))):
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.07); on_floor(bpy.context.object, 7.0 + dx, 3.0, z)
        bpy.context.object.data.materials.append(mat(f'bauble{k}', cols[k % 4], 0.2, 0.6))

def interior(name='interior', close=False, festive=True):
    sc = reset()
    starry_world(1.0)
    wall = panel_mat('wall', (0.55, 0.52, 0.46), (0.2, 0.19, 0.17), scale=0.45, coord='UV')
    deck = panel_mat('deck', (0.26, 0.25, 0.24), (0.1, 0.1, 0.1), scale=0.8, rough=0.55, coord='UV')
    ceil = panel_mat('ceil', (0.5, 0.48, 0.44), (0.18, 0.17, 0.16), scale=0.5, coord='UV')
    rib = mat('rib', (0.62, 0.62, 0.64), 0.35, 0.6)
    dark = mat('frame', (0.07, 0.07, 0.08), 0.3, 0.8)
    glow = mat('strip', (1, 1, 1), emit=(1.0, 0.85, 0.62), strength=8)
    cube = mat('cube', (0.95, 0.72, 0.15), 0.4)
    segs = 168
    # the swept shell: floor, chamfers, ceiling
    sweep_mesh('floor', [(RO - BEV, YB), (RO, YB - BEV), (RO, YF + BEV), (RO - BEV, YF)], TH0, TH1, segs, deck, cells=8)
    sweep_mesh('ceiling', [(RI + BEV, YF), (RI, YF + BEV), (RI, YB - BEV), (RI + BEV, YB)], TH0, TH1, segs, ceil, cells=8)
    # side walls: annular sectors at y = YB / YF, bottom edge on the floor arc,
    # top edge on the ceiling arc; the porthole is cut through the back one
    for yy, nm in ((YB, 'back'), (YF, 'front')):
        o = sweep_mesh(nm, [(RO - BEV, yy), (RI + BEV, yy)], TH0, TH1, segs, wall, cells=12)
        so = o.modifiers.new('solid', 'SOLIDIFY'); so.thickness = 0.3; so.offset = 0
        bpy.context.view_layer.objects.active = o; bpy.ops.object.modifier_apply(modifier='solid')
        if nm == 'back':
            bpy.ops.mesh.primitive_cylinder_add(vertices=96, radius=1.55, depth=3, location=(4.6, YB, 3.15), rotation=(math.radians(90), 0, 0))
            hole = bpy.context.object
            bo = o.modifiers.new('hole', 'BOOLEAN'); bo.object = hole; bo.operation = 'DIFFERENCE'; bo.solver = 'EXACT'
            bpy.context.view_layer.objects.active = o; bpy.ops.object.modifier_apply(modifier='hole')
            bpy.data.objects.remove(hole)
    # porthole frame + bolts
    bpy.ops.mesh.primitive_torus_add(major_radius=1.6, minor_radius=0.18, location=(4.6, YB - 0.18, 3.15), rotation=(math.radians(90), 0, 0))
    bpy.context.object.data.materials.append(dark); bpy.ops.object.shade_smooth()
    for i in range(12):
        a = i * math.tau / 12
        bpy.ops.mesh.primitive_cylinder_add(radius=0.06, depth=0.08, location=(4.6 + 1.6 * math.cos(a), YB - 0.34, 3.15 + 1.6 * math.sin(a)), rotation=(math.radians(90), 0, 0))
        bpy.context.object.data.materials.append(rib)
    # pressure-frame collars every 10 degrees, 0.22 proud all round the section:
    # hoops across floor, ceiling and both walls
    e = 0.22
    collar = [(RO - BEV - 0.02, YB - 0.16), (RO - e, YB - BEV), (RO - e, YF + BEV), (RO - BEV - 0.02, YF + 0.16),
              (RI + BEV + 0.02, YF + 0.16), (RI + e, YF + BEV), (RI + e, YB - BEV), (RI + BEV + 0.02, YB - 0.16)]
    for d in FRAMES:
        a = math.radians(d)
        sweep_mesh(f'collar{d:.0f}', collar, a - 0.18 / RO, a + 0.18 / RO, 1, rib, closed=True)
    # ceiling lamps: strips running ALONG the ring, so they follow its curve
    bays = list(zip(FRAMES, FRAMES[1:]))
    for yy in (-6.0, 0.5):
        for a, b in bays:
            gap = 1.2 / RI   # lamps stop 1.2 m short of each frame
            sweep_mesh(f'lamp{a:.0f}_{yy}', [(RI + 0.05, yy - 0.3), (RI + 0.05, yy + 0.3)], math.radians(a) + gap, math.radians(b) - gap, 8, glow)
    # dressing, square to the floor: shelf + Sunspot Cube, hatch, crate
    bpy.ops.mesh.primitive_cube_add(scale=(0.9, 0.35, 0.06)); on_wall(bpy.context.object, -7.2, 1.9, YB - 0.5)
    bpy.context.object.data.materials.append(rib)
    bpy.ops.mesh.primitive_cube_add(scale=(0.25, 0.25, 0.25)); on_wall(bpy.context.object, -7.2, 2.22, YB - 0.55)
    bpy.context.object.data.materials.append(cube)
    bpy.ops.mesh.primitive_cube_add(scale=(0.85, 0.06, 1.3)); on_wall(bpy.context.object, -2.6, 1.45, YB - 0.2)
    bpy.context.object.data.materials.append(mat('hatch', (0.5, 0.52, 0.56), 0.4, 0.5))
    bpy.ops.mesh.primitive_cube_add(scale=(0.55, 0.55, 0.5)); on_floor(bpy.context.object, 7.0, 3.4, 0.5)
    bpy.context.object.data.materials.append(mat('crate', (0.66, 0.36, 0.14), 0.7))
    if festive:
        christmas()
    # Neptune outside the porthole. The sun lights ONLY Neptune (light linking):
    # no sunbeam falls through the module (owner 2026-12-12).
    nep = neptune((12, 60, 1), 14)
    outside = bpy.data.collections.new('outside')
    bpy.context.scene.collection.children.link(outside)
    for c in list(nep.users_collection):
        c.objects.unlink(nep)
    outside.objects.link(nep)
    sl = sun((-0.5, 1, 0.2), 3.0)
    sl.light_linking.receiver_collection = outside
    sl.light_linking.blocker_collection = outside
    # each lamp casts its own light: area lights just under the strips
    for yy in (-6.0, 0.5):
        for a, b in bays:
            th = math.radians((a + b) / 2)
            bpy.ops.object.light_add(type='AREA', location=rpt(RI + 0.25, yy, th))
            l = bpy.context.object; l.data.energy = 45; l.data.size = 1.0; l.data.color = (1, 0.86, 0.68)
            l.rotation_euler = (0, -th, 0)
    bpy.ops.object.light_add(type='POINT', location=(4.6, 3.5, 3.2))
    p = bpy.context.object; p.data.energy = 120; p.data.color = (0.45, 0.62, 1.0)
    if close:
        camera((4.6, 1.2, 3.15), (4.6, 5, 3.15), lens=34)
    else:
        camera((0, -10.5, 2.4), (0, 5, 2.55), lens=30)
    render(name)

# 2. Exterior: the Bernal wheel turning over Neptune.
def exterior():
    sc = reset()
    starry_world(1.2)
    hull = mat('hull', (0.86, 0.85, 0.82), 0.35, 0.3)
    dark = mat('dark', (0.12, 0.12, 0.14), 0.3, 0.7)
    win = mat('win', (0.1, 0.1, 0.1), emit=(1.0, 0.82, 0.5), strength=6)
    bpy.ops.object.empty_add(location=(0, 0, 0))
    pivot = bpy.context.object
    parts = []
    bpy.ops.mesh.primitive_torus_add(major_radius=4, minor_radius=0.55, major_segments=128, minor_segments=32)
    parts.append(bpy.context.object); bpy.context.object.data.materials.append(hull); bpy.ops.object.shade_smooth()
    for i in range(48):
        a = i * math.tau / 48
        bpy.ops.mesh.primitive_cube_add(location=(4.5 * math.cos(a), 4.5 * math.sin(a), 0.0), scale=(0.06, 0.13, 0.1), rotation=(0, 0, a))
        parts.append(bpy.context.object); bpy.context.object.data.materials.append(win)
    for i in range(3):
        a = i * math.tau / 3 + 0.4
        bpy.ops.mesh.primitive_cylinder_add(radius=0.12, depth=3.5, location=(2.15 * math.cos(a), 2.15 * math.sin(a), 0), rotation=(0, math.radians(90), a))
        parts.append(bpy.context.object); bpy.context.object.data.materials.append(hull)
    bpy.ops.mesh.primitive_cylinder_add(radius=0.6, depth=1.6)
    parts.append(bpy.context.object); bpy.context.object.data.materials.append(dark)
    for o in parts:
        o.parent = pivot
    pivot.rotation_euler = (math.radians(68), math.radians(-12), 0)
    neptune((14, 34, -16), 24)
    sun((-1, 0.6, -0.25), 4.5)
    camera((-2, -24, 3.0), (3.0, 0, -1.6), lens=34)
    render('exterior')

# 3. Deep space with Neptune's limb.
def space():
    sc = reset()
    starry_world(1.3)
    neptune((10, 44, -24), 28)
    sun((-1, 0.8, 0.1), 4.0)
    camera((0, -10, 0), (0, 10, 2), lens=30)
    render('space')

for job in (sys.argv[-2].split(',') if len(sys.argv) > 2 else ['interior','porthole','exterior','space']):
    {'interior': interior, 'porthole': lambda: interior('porthole', close=True), 'exterior': exterior, 'space': space}[job]()
