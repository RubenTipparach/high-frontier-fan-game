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

def panel_mat(name, base, seam, scale=2.0, rough=0.45):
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
    nt.links.new(tc.outputs['Object'], br.inputs['Vector'])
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
def christmas():
    # Tinsel garland swagged between the wall ribs, string lights along it, a tree
    # on the crate. The bulbs are emissive: they light the room themselves.
    tinsel = mat('tinsel', (0.95, 0.72, 0.2), 0.25, 1.0)
    xs = [-8.5, -4.6, -0.8, 1.6, 7.6]
    curve = bpy.data.curves.new('garland', 'CURVE'); curve.dimensions = '3D'
    curve.bevel_depth = 0.07; curve.bevel_resolution = 3
    sp = curve.splines.new('POLY'); pts = []
    for a, b in zip(xs, xs[1:]):
        for k in range(12):
            u = k / 12
            pts.append((a + (b - a) * u, 4.55, 5.3 - 0.55 * math.sin(math.pi * u)))
    pts.append((xs[-1], 4.55, 5.3))
    sp.points.add(len(pts) - 1)
    for p_, c in zip(sp.points, pts): p_.co = (*c, 1)
    g = bpy.data.objects.new('garland', curve); bpy.context.scene.collection.objects.link(g)
    g.data.materials.append(tinsel)
    cols = [(1, 0.15, 0.1), (0.2, 1, 0.3), (1, 0.8, 0.15), (0.25, 0.45, 1)]
    for k, c in enumerate(pts[::3]):
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.09, location=(c[0], c[1] - 0.06, c[2] - 0.12))
        bpy.context.object.data.materials.append(mat(f'bulb{k}', cols[k % 4], emit=cols[k % 4], strength=14))
    # the tree on the crate: three cones and a star
    green = mat('tree', (0.06, 0.32, 0.12), 0.6)
    for k, (r, h, z) in enumerate(((0.55, 0.8, 1.45), (0.42, 0.7, 1.85), (0.28, 0.55, 2.2))):
        bpy.ops.mesh.primitive_cone_add(vertices=24, radius1=r, depth=h, location=(7.0, 3.4, z))
        bpy.context.object.data.materials.append(green)
    bpy.ops.mesh.primitive_ico_sphere_add(radius=0.12, location=(7.0, 3.4, 2.55))
    bpy.context.object.data.materials.append(mat('star', (1, 0.85, 0.3), emit=(1, 0.8, 0.25), strength=20))
    for k, (dx, z) in enumerate(((-0.25, 1.4), (0.3, 1.6), (-0.15, 1.95), (0.2, 2.1))):
        bpy.ops.mesh.primitive_uv_sphere_add(radius=0.07, location=(7.0 + dx, 3.0, z))
        bpy.context.object.data.materials.append(mat(f'bauble{k}', cols[k % 4], 0.2, 0.6))

def interior(name='interior', close=False, festive=True):
    sc = reset()
    starry_world(1.0)
    wall = panel_mat('wall', (0.55, 0.52, 0.46), (0.2, 0.19, 0.17), scale=1.4)
    deck = panel_mat('deck', (0.26, 0.25, 0.24), (0.1, 0.1, 0.1), scale=0.8, rough=0.55)
    rib = mat('rib', (0.62, 0.62, 0.64), 0.35, 0.6)
    dark = mat('frame', (0.07, 0.07, 0.08), 0.3, 0.8)
    glow = mat('strip', (1, 1, 1), emit=(1.0, 0.85, 0.62), strength=8)
    cube = mat('cube', (0.95, 0.72, 0.15), 0.4)

    # curved deck: the inside of a big drum (the Bernal's spin floor)
    bpy.ops.mesh.primitive_cylinder_add(vertices=256, radius=26, depth=22, end_fill_type='NOTHING', location=(0, -4, 26), rotation=(math.radians(90), 0, 0))
    floor = bpy.context.object
    floor.data.materials.append(deck)
    bpy.ops.object.shade_smooth()
    # back wall with a round porthole cut through it
    bpy.ops.mesh.primitive_cube_add(location=(0, 5, 3), scale=(12, 0.15, 4))
    back = bpy.context.object
    back.data.materials.append(wall)
    bpy.ops.mesh.primitive_cylinder_add(vertices=96, radius=1.55, depth=2, location=(4.6, 5, 3.15), rotation=(math.radians(90), 0, 0))
    hole = bpy.context.object
    bo = back.modifiers.new('hole', 'BOOLEAN'); bo.object = hole; bo.operation = 'DIFFERENCE'; bo.solver = 'EXACT'
    bpy.context.view_layer.objects.active = back
    bpy.ops.object.modifier_apply(modifier='hole')
    bpy.data.objects.remove(hole)
    bpy.ops.mesh.primitive_torus_add(major_radius=1.6, minor_radius=0.18, location=(4.6, 4.82, 3.15), rotation=(math.radians(90), 0, 0))
    bpy.context.object.data.materials.append(dark)
    bpy.ops.object.shade_smooth()
    for i in range(12):
        a = i * math.tau / 12
        bpy.ops.mesh.primitive_cylinder_add(radius=0.06, depth=0.08, location=(4.6 + 1.6 * math.cos(a), 4.66, 3.15 + 1.6 * math.sin(a)), rotation=(math.radians(90), 0, 0))
        bpy.context.object.data.materials.append(rib)
    # ribs and ceiling
    for x in (-8.5, -4.6, -0.8, 1.6, 7.6):
        box('rib', (x, 4.75, 3.1), (0.28, 0.35, 6.4), rib)
    box('ceiling', (0, -4, 6.25), (26, 22, 0.3), wall)
    # enclosed: side walls and a wall behind the camera (owner 2026-12-12). The
    # porthole glass is the only opening to space.
    for x in (-11.6, 11.6):
        box('side', (x, -4, 3.2), (0.3, 22, 6.6), wall)
    box('front', (0, -14.6, 3.2), (24, 0.3, 6.6), wall)
    for x in (-6, 0, 6):
        box('strip', (x, 2.5, 6.05), (3.2, 0.35, 0.06), glow)
    # shelf + Sunspot Cube (left)
    box('shelf', (-7.2, 4.5, 1.9), (1.8, 0.7, 0.12), rib)
    box('sunspot', (-7.2, 4.4, 2.22), (0.5, 0.5, 0.5), cube)
    # a crate and a hatch for set dressing
    box('hatch', (-2.6, 4.82, 1.55), (1.7, 0.12, 2.6), mat('hatch', (0.5, 0.52, 0.56), 0.4, 0.5))
    box('crate', (7.0, 3.4, 0.6), (1.1, 1.1, 1.0), mat('crate', (0.66, 0.36, 0.14), 0.7))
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
    # interior fill
    bpy.ops.object.light_add(type='AREA', location=(0, 0, 5.6))
    a = bpy.context.object; a.data.energy = 320; a.data.size = 10; a.data.color = (1, 0.86, 0.68)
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
