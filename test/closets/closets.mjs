// Sample closets for checking the engine and the insights on people who aren't Skyler.
// Each: {id, who, styles, rules, items}. Types and slots match the app's TYPES.
const SLOT = {tee:"top",collared:"top",crewneck:"top",hoodie:"top",knit:"top",outerwear:"layer",trousers:"bottom",joggers:"bottom",shorts:"bottom",
  shoes:"shoes",socks:"socks",cap:"cap",polo:"top",dressshirt:"top",blazer:"layer",chinos:"bottom",slacks:"bottom",loafers:"shoes",dressshoes:"shoes",tie:"tie",belt:"belt"};
const mk = (prefix, rows) => rows.map(([type, name, colour, extra], i) => ({code: String(prefix + i), type, slot: SLOT[type], name, colour, ...(extra || {})}));

export const dad = {id: "dad", who: "Business-casual dad: office four days, client meetings in a suit, weekends casual",
  styles: ["bizcas", "business", "casual"], rules: {cap: "optional", labDays: false, church: true, styles: ["bizcas", "business", "casual"]},
  items: mk(7000, [
    ["dressshirt", "White dress shirt", "white"], ["dressshirt", "Light blue dress shirt", "light blue"], ["dressshirt", "Blue stripe dress shirt", "white / blue"],
    ["dressshirt", "Pink oxford dress shirt", "pink"], ["collared", "Blue gingham button-down", "light blue / white"], ["collared", "White oxford button-down", "white"],
    ["polo", "Navy polo", "navy"], ["polo", "White golf polo", "white"], ["knit", "Navy merino quarter-zip", "navy"], ["knit", "Grey cable knit sweater", "heather grey"],
    ["tee", "Grey crew tee", "heather grey"], ["tee", "Navy crew tee", "navy"], ["hoodie", "Alma mater hoodie", "red / white"],
    ["blazer", "Navy blazer", "navy"], ["blazer", "Grey tweed sport coat", "grey"], ["blazer", "Charcoal suit jacket", "charcoal"], ["blazer", "Navy suit jacket", "navy"],
    ["outerwear", "Camel wool overcoat", "camel"], ["outerwear", "Black puffer jacket", "black"], ["outerwear", "Khaki trench coat", "khaki"],
    ["chinos", "Khaki chinos", "khaki"], ["chinos", "Navy chinos", "navy"], ["chinos", "Grey chinos", "grey"],
    ["slacks", "Charcoal suit trousers", "charcoal"], ["slacks", "Navy suit trousers", "navy"], ["slacks", "Grey wool dress pants", "grey"],
    ["trousers", "Dark wash jeans", "navy"], ["shorts", "Khaki shorts", "khaki"],
    ["loafers", "Brown penny loafers", "brown"], ["dressshoes", "Black cap-toe oxfords", "black"], ["dressshoes", "Brown wingtips", "dark brown"],
    ["shoes", "White leather sneakers", "white"], ["shoes", "Grey running sneakers", "grey"],
    ["belt", "Brown leather belt", "brown"], ["belt", "Black dress belt", "black"],
    ["tie", "Navy silk tie", "navy"], ["tie", "Burgundy silk tie", "burgundy"], ["tie", "Green knit tie", "forest green"],
    ["socks", "Black dress socks", "black", {qty: 6}], ["socks", "Navy dress socks", "navy", {qty: 4}], ["socks", "Argyle dress socks", "burgundy / navy"],
    ["socks", "White athletic socks", "white", {qty: 8}], ["cap", "Navy golf cap", "navy"],
  ])};

export const starter = {id: "starter", who: "New tester, tiny closet: first week, eight pieces",
  styles: ["casual"], rules: {cap: "optional", labDays: false, church: false},
  items: mk(7100, [
    ["tee", "White tee", "white"], ["tee", "Black tee", "black"], ["tee", "Band tee", "grey / multi"], ["hoodie", "Grey hoodie", "heather grey"],
    ["trousers", "Light wash jeans", "light denim"], ["joggers", "Black joggers", "black"], ["shoes", "White sneakers", "white"], ["socks", "White crew socks", "white", {qty: 5}],
  ])};

export const tiny = {id: "tiny", who: "Bare minimum: one top, one pair of pants, one pair of shoes, socks",
  styles: ["casual"], rules: {cap: "optional"},
  items: mk(7150, [["tee", "Navy tee", "navy"], ["trousers", "Jeans", "denim"], ["shoes", "Black sneakers", "black"], ["socks", "Black socks", "black"]])};

export const youngPro = {id: "youngpro", who: "Young professional: smart casual office, casual weekends",
  styles: ["smart", "casual"], rules: {cap: "optional", styles: ["smart", "casual"]},
  items: mk(7200, [
    ["polo", "Black knit polo", "black"], ["polo", "Sage pique polo", "sage"], ["collared", "Light blue oxford button-up", "light blue"],
    ["collared", "Olive overshirt", "olive"], ["knit", "Cream knit sweater", "cream"], ["knit", "Navy merino sweater", "navy"],
    ["tee", "White tee", "white"], ["tee", "Black tee", "black"], ["tee", "Vintage graphic tee", "faded black / multi"], ["crewneck", "Grey crewneck", "heather grey"],
    ["outerwear", "Suede trucker jacket", "tan"], ["outerwear", "Navy rain shell", "navy"], ["blazer", "Unstructured navy blazer", "navy"],
    ["chinos", "Stone chinos", "stone"], ["trousers", "Black jeans", "black"], ["trousers", "Dark wash jeans", "navy"], ["trousers", "Pleated wool trousers", "charcoal"],
    ["shorts", "Linen shorts", "cream"],
    ["shoes", "White leather sneakers", "white"], ["loafers", "Brown suede loafers", "brown"], ["shoes", "Black chelsea boots", "black"], ["shoes", "Retro running sneakers", "grey / orange"],
    ["belt", "Brown leather belt", "brown"], ["socks", "Black socks", "black", {qty: 5}], ["socks", "Cream ribbed socks", "cream", {qty: 3}], ["cap", "Black cap", "black"],
  ])};

export const suits = {id: "suits", who: "Business only: lawyer, suits every weekday",
  styles: ["business"], rules: {cap: "never", styles: ["business"]},
  items: mk(7300, [
    ["dressshirt", "White dress shirt", "white"], ["dressshirt", "Light blue dress shirt", "light blue"], ["dressshirt", "White twill dress shirt", "white"],
    ["blazer", "Charcoal suit jacket", "charcoal"], ["blazer", "Navy suit jacket", "navy"],
    ["slacks", "Charcoal suit trousers", "charcoal"], ["slacks", "Navy suit trousers", "navy"],
    ["dressshoes", "Black cap-toe oxfords", "black"], ["dressshoes", "Dark brown oxfords", "dark brown"],
    ["tie", "Navy grenadine tie", "navy"], ["tie", "Burgundy repp stripe tie", "burgundy / navy"], ["tie", "Silver tie", "grey"],
    ["belt", "Black dress belt", "black"], ["belt", "Brown dress belt", "dark brown"], ["socks", "Navy over-the-calf socks", "navy", {qty: 6}], ["socks", "Charcoal dress socks", "charcoal", {qty: 4}],
    ["outerwear", "Navy wool overcoat", "navy"],
  ])};

export const all = [dad, starter, tiny, youngPro, suits];
export const dataOf = c => ({wardrobe: {items: c.items.map(i => ({...i})), rules: c.rules}, log: {worn: [], planned: []}, laundry: {wash_after: {}, washed: {}, dirtied: {}}});
